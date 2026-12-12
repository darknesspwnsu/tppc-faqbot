import { getDb } from "../db.js";

export class RichardRoleError extends Error {}

// Wallet writers call this once, after acquiring ALL their wallet locks. The
// single revision row serializes commits within a guild, even when operations
// overlap on different users. Members in the same commit reached it together.
export async function recordBalanceChanges(db, guildId, userIds) {
  await db.execute(`INSERT INTO richard_role_settings (guild_id, revision)
    VALUES (?, 1) ON DUPLICATE KEY UPDATE revision = revision + 1, pending = IF(enabled, 1, pending)`, [guildId]);
  // Bound prepared statement sizes even for a round with many winners.
  for (let start = 0; start < userIds.length; start += 100) {
    const page = userIds.slice(start, start + 100);
    const placeholders = page.map(() => "?").join(",");
    await db.execute(`UPDATE points_wallets SET reached_order = (
      SELECT revision FROM richard_role_settings WHERE guild_id = ?
    ), updated_at = updated_at WHERE guild_id = ? AND user_id IN (${placeholders})`, [guildId, guildId, ...page]);
  }
}

export async function listRichardCandidates(guildId, offset = 0, limit = 100, db = getDb()) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new RangeError("Invalid page of Richard role candidates.");
  }
  // Legacy wallets have order zero. Use their original second-resolution
  // timestamp; unresolved legacy ties and simultaneous awards use numeric ID.
  const [rows] = await db.execute(`SELECT user_id, balance FROM points_wallets
    WHERE guild_id = ? AND balance > 50
    ORDER BY balance DESC, reached_order, CASE WHEN reached_order = 0 THEN updated_at END,
      CHAR_LENGTH(user_id), user_id LIMIT ${limit} OFFSET ${offset}`, [guildId]);
  return rows.map(row => ({ userId: row.user_id, balance: row.balance }));
}

export async function getRichardSettings(guildId, db = getDb(), forUpdate = false) {
  const [rows] = await db.execute(`SELECT role_id, cleanup_role_id, holder_id, enabled, pending, last_error,
    CAST(revision AS CHAR) AS revision FROM richard_role_settings WHERE guild_id = ?${forUpdate ? " FOR UPDATE" : ""}`, [guildId]);
  const row = rows[0];
  if (!row || (!row.role_id && !row.cleanup_role_id && !row.last_error)) return null;
  return {
    roleId: row.role_id, cleanupRoleId: row.cleanup_role_id, holderId: row.holder_id,
    enabled: Boolean(row.enabled), pending: Boolean(row.pending), lastError: row.last_error, revision: row.revision,
  };
}

export async function listRichardGuilds({ pendingOnly = false } = {}, db = getDb()) {
  const condition = pendingOnly ? "pending = 1" : "(pending = 1 OR enabled = 1)";
  const [rows] = await db.execute(`SELECT guild_id FROM richard_role_settings WHERE ${condition}`);
  return rows.map(row => row.guild_id);
}

async function lockSettings(db, guildId) {
  await db.execute(`INSERT INTO richard_role_settings (guild_id) VALUES (?)
    ON DUPLICATE KEY UPDATE guild_id = VALUES(guild_id)`, [guildId]);
  return getRichardSettings(guildId, db, true);
}

// Called at the end of the catalogue write transaction. Its exclusive lock is
// shared with the bind check, so concurrent listings and bindings cannot both win.
export async function assertShopRoleAvailable(db, guildId, roleId) {
  const settings = await lockSettings(db, guildId);
  if (settings && (roleId === settings.roleId || roleId === settings.cleanupRoleId)) {
    throw new RichardRoleError("That role is reserved for /richardrole. Choose another shop role.");
  }
}

export async function configureRichardRole(guildId, { roleId = null, enabled }, connection) {
  if (typeof enabled !== "boolean") throw new TypeError("Choose whether the Richard role is enabled.");
  const db = connection || await getDb().getConnection();
  try {
    await db.beginTransaction();
    const settings = await lockSettings(db, guildId);
    const selectedRole = roleId || settings?.roleId;
    if (!selectedRole) throw new RichardRoleError("Select a role with /richardrole enable first.");
    const changing = Boolean(settings?.roleId && selectedRole !== settings.roleId);
    if (changing && settings.cleanupRoleId) {
      throw new RichardRoleError("Cleanup of the previous role is still pending. Retry after it finishes.");
    }
    if (enabled || changing || !settings?.roleId) {
      // Single consistent read of active/paused listings and surviving receipts.
      const [rows] = await db.execute(`SELECT EXISTS(SELECT 1 FROM shop_items WHERE guild_id = ? AND role_id = ?)
        OR EXISTS(SELECT 1 FROM shop_purchases WHERE guild_id = ? AND role_id = ?) AS used`,
      [guildId, selectedRole, guildId, selectedRole]);
      if (rows[0].used) throw new RichardRoleError("That role has a shop listing or an outstanding purchase. Choose a dedicated role.");
    }
    const cleanupRole = changing ? settings.roleId : settings?.cleanupRoleId || null;
    await db.execute(`UPDATE richard_role_settings SET role_id = ?, cleanup_role_id = ?, enabled = ?,
      pending = 1, last_error = NULL, revision = revision + 1 WHERE guild_id = ?`,
    [selectedRole, cleanupRole, Number(enabled), guildId]);
    const result = await getRichardSettings(guildId, db);
    await db.commit();
    return result;
  } catch (err) {
    await db.rollback().catch(() => {});
    throw err;
  } finally {
    if (!connection) db.release();
  }
}

export async function setRichardResult(guildId, { revision, holderId, lastError = null, cleanupComplete = false }, db = getDb()) {
  const message = lastError && String(lastError).slice(0, 512);
  const [result] = await db.execute(`UPDATE richard_role_settings SET holder_id = ?,
    last_error = IF(role_id IS NULL AND ? IS NULL, last_error, ?),
    cleanup_role_id = IF(?, NULL, cleanup_role_id), pending = ?
    WHERE guild_id = ? AND revision = CAST(? AS UNSIGNED)`,
  [holderId ?? null, message, message, Number(cleanupComplete), Number(Boolean(message)), guildId, revision]);
  return Boolean(result.affectedRows);
}

export async function disableMissingRichardRole(guildId, roleId, db = getDb()) {
  await db.execute(`UPDATE richard_role_settings SET enabled = 0, role_id = NULL, holder_id = NULL,
    pending = (cleanup_role_id IS NOT NULL), revision = revision + 1,
    last_error = 'The configured role was deleted. Select a role with /richardrole enable.'
    WHERE guild_id = ? AND role_id = ?`, [guildId, roleId]);
}

// The lock spans Discord API calls without holding a MySQL row transaction.
// Include DATABASE() so separately configured bot deployments do not interfere.
export async function withRichardGuildLock(guildId, callback) {
  const db = await getDb().getConnection();
  const name = "CONCAT('richard:', LEFT(SHA2(CONCAT(DATABASE(), ':', ?), 256), 56))";
  let acquired = false;
  try {
    const [rows] = await db.execute(`SELECT GET_LOCK(${name}, 5) AS acquired`, [guildId]);
    acquired = rows[0].acquired === 1;
    if (!acquired) throw new RichardRoleError("A role update is already in progress. Try again shortly.");
    return await callback(db);
  } finally {
    if (acquired) {
      try { await db.execute(`SELECT RELEASE_LOCK(${name})`, [guildId]); }
      catch (error) { db.destroy(); throw error; }
    }
    db.release();
  }
}
