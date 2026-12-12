import { getDb } from "../db.js";
import { ensureWalletRanking, POINTS_SCHEMA } from "./points_schema.js";
import { recordBalanceChanges } from "./richard_role_store.js";

// Only these source identifiers may be interpolated as leaderboard table names.
export const SCORE_TABLES = Object.freeze({
  loot: "loot_scores",
  trivia: "trivia_scores",
  scramble: "pokemon_scramble_scores",
});

export const WALLET_MIGRATION = "shared_wallet_v1";

export class PointsError extends Error {}

export async function withPointsTransaction(fn, pool = getDb()) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await fn(connection);
    await connection.commit();
    return result;
  } catch (err) {
    await connection.rollback().catch(() => {});
    throw err;
  } finally {
    connection.release();
  }
}

// Run after the source score tables have been created, before starting the bot.
// The marker and seed commit together, so a retry after failure cannot mint points.
export async function initializePoints(pool = getDb()) {
  for (const sql of POINTS_SCHEMA) await pool.execute(sql);
  await ensureWalletRanking(pool);
  return withPointsTransaction(async connection => {
    const [marker] = await connection.execute(
      "INSERT IGNORE INTO points_migrations (migration_id) VALUES (?)", [WALLET_MIGRATION]
    );
    if (!marker.affectedRows) return false;
    await connection.execute(`INSERT INTO points_wallets (guild_id, user_id, balance)
      SELECT guild_id, user_id, SUM(score) FROM (
        SELECT guild_id, user_id, score FROM loot_scores
        UNION ALL SELECT guild_id, user_id, score FROM trivia_scores
        UNION ALL SELECT guild_id, user_id, score FROM pokemon_scramble_scores
      ) AS existing_scores GROUP BY guild_id, user_id
      ON DUPLICATE KEY UPDATE balance = points_wallets.balance + VALUES(balance)`);
    // Receipts and historical events retain their original audit information.
    await connection.execute("UPDATE shop_items SET currency = 'points' WHERE currency IN ('loot', 'trivia', 'scramble')");
    return true;
  }, pool);
}

export async function walletBalance(guildId, userId) {
  const [rows] = await getDb().execute(
    "SELECT balance FROM points_wallets WHERE guild_id = ? AND user_id = ?", [guildId, userId]
  );
  const balance = Number(rows[0]?.balance || 0);
  if (!Number.isSafeInteger(balance) || balance < 0) throw new RangeError("Points balance is outside the supported range.");
  return balance;
}

export async function listWalletLeaderboard(guildId, limit = 10) {
  validateIdentity(guildId);
  if (!Number.isInteger(limit) || limit < 1 || limit > 25) {
    throw new RangeError("Choose a leaderboard limit from 1 to 25.");
  }
  // Match the Richard role's tie order while including every positive wallet.
  const [rows] = await getDb().execute(`SELECT user_id, balance FROM points_wallets
    WHERE guild_id = ? AND balance > 0
    ORDER BY balance DESC, reached_order, CASE WHEN reached_order = 0 THEN updated_at END,
      CHAR_LENGTH(user_id), user_id LIMIT ${limit}`, [guildId]);
  return rows.map(row => {
    const balance = Number(row.balance);
    if (!Number.isSafeInteger(balance) || balance <= 0) throw new RangeError("Points balance is outside the supported range.");
    return { userId: String(row.user_id), balance };
  });
}

export async function awardPoints({ guildId, source, winners, points = 1 }) {
  if (!Object.hasOwn(SCORE_TABLES, source)) throw new TypeError("Unknown points source.");
  if (!Number.isSafeInteger(points) || points < 0) throw new RangeError("Points must be a non-negative safe integer.");
  if (!Array.isArray(winners)) throw new TypeError("Points winners must be an array.");
  if (!winners.length || points === 0) return;
  const uniqueWinners = new Map();
  for (const winner of winners) {
    if (!guildId || !winner?.userId) throw new TypeError("Points awards need a server and member ID.");
    const displayName = Array.from(String(winner.displayName || winner.userId).toWellFormed())
      .slice(0, 128).join("");
    uniqueWinners.set(String(winner.userId), displayName);
  }
  const nowMs = Date.now();
  const entries = [...uniqueWinners.entries()].sort(([left], [right]) => left.localeCompare(right));
  await withPointsTransaction(async connection => {
    // Consistent member order avoids lock inversions when two rounds finish together.
    for (const [userId, displayName] of entries) {
      await connection.execute(`INSERT INTO ${SCORE_TABLES[source]}
        (guild_id, user_id, display_name, score, last_win_at_ms) VALUES (?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE display_name = VALUES(display_name),
          score = score + VALUES(score), last_win_at_ms = VALUES(last_win_at_ms)`,
      [String(guildId), userId, displayName, points, nowMs]);
      await connection.execute(`INSERT INTO points_wallets (guild_id, user_id, balance)
        VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE balance = balance + VALUES(balance)`,
      [String(guildId), userId, points]);
    }
    await recordBalanceChanges(connection, String(guildId), entries.map(([userId]) => userId));
  });
}

function validateIdentity(...ids) {
  if (ids.some(id => typeof id !== "string" || !id.trim() || id.length > 32)) {
    throw new PointsError("Choose a valid server and member.");
  }
}

function validateReason(reason) {
  const value = typeof reason === "string" ? reason.trim() : "";
  if (!value || value.length > 500) throw new PointsError("Provide a reason between 1 and 500 characters.");
  return value;
}

function validateAmount(amount) {
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > 1_000_000) {
    throw new PointsError("Choose a whole number of points from 1 to 1,000,000.");
  }
}

async function lockedBalance(connection, guildId, userId) {
  await connection.execute("INSERT IGNORE INTO points_wallets (guild_id, user_id, balance) VALUES (?, ?, 0)", [guildId, userId]);
  const [rows] = await connection.execute("SELECT balance FROM points_wallets WHERE guild_id = ? AND user_id = ? FOR UPDATE", [guildId, userId]);
  const balance = Number(rows[0]?.balance);
  if (!Number.isSafeInteger(balance) || balance < 0) throw new PointsError("This wallet balance is outside the supported range.");
  return balance;
}

async function recordAdjustment(connection, { guildId, actorId, userId, action, counterpartyId = null, amount, reason }) {
  await connection.execute(`INSERT INTO points_adjustments
    (guild_id, actor_id, user_id, action, counterparty_id, amount, reason) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  [guildId, actorId, userId, action, counterpartyId, amount, reason]);
}

export async function adjustPoints({ guildId, actorId, userId, amount, action, reason }) {
  validateIdentity(guildId, actorId, userId);
  validateAmount(amount);
  const note = validateReason(reason);
  if (action !== "credit" && action !== "debit") throw new PointsError("Choose credit or debit.");
  return withPointsTransaction(async connection => {
    const previous = await lockedBalance(connection, guildId, userId);
    if (action === "debit" && previous < amount) throw new PointsError("This member does not have enough points.");
    const balance = previous + (action === "credit" ? amount : -amount);
    if (!Number.isSafeInteger(balance)) throw new PointsError("This wallet would exceed the supported points limit.");
    await connection.execute("UPDATE points_wallets SET balance = ? WHERE guild_id = ? AND user_id = ?", [balance, guildId, userId]);
    await recordAdjustment(connection, { guildId, actorId, userId, amount, action, reason: note });
    await recordBalanceChanges(connection, guildId, [userId]);
    return { balance };
  });
}

// Record the actual signed change, including a no-op, so set operations remain
// auditable without treating a target balance as an amount that was awarded.
export async function setPoints({ guildId, actorId, userId, amount, reason }) {
  validateIdentity(guildId, actorId, userId);
  if (!Number.isSafeInteger(amount) || amount < 0 || amount > 1_000_000) {
    throw new PointsError("Choose a whole balance from 0 to 1,000,000 points.");
  }
  const note = validateReason(reason);
  return withPointsTransaction(async connection => {
    const previousBalance = await lockedBalance(connection, guildId, userId);
    const delta = amount - previousBalance;
    const action = delta > 0 ? "set_credit" : delta < 0 ? "set_debit" : "set_unchanged";
    await connection.execute("UPDATE points_wallets SET balance = ? WHERE guild_id = ? AND user_id = ?", [amount, guildId, userId]);
    await recordAdjustment(connection, { guildId, actorId, userId, amount: Math.abs(delta), action, reason: note });
    if (delta) await recordBalanceChanges(connection, guildId, [userId]);
    return { balance: amount, previousBalance, delta };
  });
}

export async function transferPoints({ guildId, actorId, fromUserId, toUserId, amount, reason }) {
  validateIdentity(guildId, actorId, fromUserId, toUserId);
  if (fromUserId === toUserId) throw new PointsError("Choose two different members for a transfer.");
  if (amount !== "all") validateAmount(amount);
  const note = validateReason(reason);
  return withPointsTransaction(async connection => {
    const balances = new Map();
    for (const userId of [fromUserId, toUserId].sort()) {
      balances.set(userId, await lockedBalance(connection, guildId, userId));
    }
    const transferred = amount === "all" ? balances.get(fromUserId) : amount;
    if (!transferred || balances.get(fromUserId) < transferred) throw new PointsError("The source member does not have enough points.");
    const fromBalance = balances.get(fromUserId) - transferred;
    const toBalance = balances.get(toUserId) + transferred;
    if (!Number.isSafeInteger(toBalance)) throw new PointsError("The destination wallet would exceed the supported points limit.");
    await connection.execute("UPDATE points_wallets SET balance = ? WHERE guild_id = ? AND user_id = ?", [fromBalance, guildId, fromUserId]);
    await connection.execute("UPDATE points_wallets SET balance = ? WHERE guild_id = ? AND user_id = ?", [toBalance, guildId, toUserId]);
    await recordAdjustment(connection, { guildId, actorId, userId: fromUserId, action: "transfer_out", counterpartyId: toUserId, amount: transferred, reason: note });
    await recordAdjustment(connection, { guildId, actorId, userId: toUserId, action: "transfer_in", counterpartyId: fromUserId, amount: transferred, reason: note });
    await recordBalanceChanges(connection, guildId, [fromUserId, toUserId]);
    return { amount: transferred, fromBalance, toBalance };
  });
}

export async function listPointAdjustments(guildId, userId, limit = 10) {
  validateIdentity(guildId, userId);
  const count = Number.isInteger(limit) ? Math.max(1, Math.min(50, limit)) : 10;
  const [rows] = await getDb().execute(`SELECT id, guild_id, actor_id, user_id, action, counterparty_id, amount, reason, created_at
    FROM points_adjustments WHERE guild_id = ? AND user_id = ? ORDER BY id DESC LIMIT ${count}`, [guildId, userId]);
  return rows;
}
