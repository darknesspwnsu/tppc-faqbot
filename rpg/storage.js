// rpg/storage.js
//
// DB helpers for leaderboard caching.

import { DateTime } from "luxon";
import { getDb } from "../db.js";

function sanitizeJsonText(text) {
  return String(text || "").replace(/\u2640/g, "F").replace(/\u2642/g, "M");
}

export async function upsertLeaderboard({ challenge, payload }) {
  const db = getDb();
  const text = JSON.stringify(payload ?? {});
  await db.execute(
    `
    INSERT INTO rpg_leaderboards (challenge, payload)
    VALUES (?, ?)
    ON DUPLICATE KEY UPDATE
      payload = VALUES(payload),
      updated_at = CURRENT_TIMESTAMP
  `,
    [challenge, text]
  );
}

export async function getLeaderboard({ challenge }) {
  const db = getDb();
  // Read both caches as epoch milliseconds so mysql2 never interprets the
  // database's wall clock in the bot host's time zone.
  const [rows] = await db.execute(
    `SELECT challenge, payload, UNIX_TIMESTAMP(updated_at) * 1000 AS updated_at_ms
     FROM rpg_leaderboards WHERE challenge = ? LIMIT 1`,
    [challenge]
  );
  const row = rows?.[0];
  if (!row) return null;
  let payload = null;
  try {
    payload = JSON.parse(String(row.payload || ""));
  } catch {
    payload = null;
  }
  return {
    challenge: row.challenge,
    payload,
    updatedAt: row.updated_at_ms == null ? null : Number(row.updated_at_ms),
  };
}

export async function upsertPokedexEntry({ entryKey, payload }) {
  const db = getDb();
  const text = sanitizeJsonText(JSON.stringify(payload ?? {}));
  await db.execute(
    `
    INSERT INTO rpg_pokedex (entry_key, payload)
    VALUES (?, ?)
    ON DUPLICATE KEY UPDATE
      payload = VALUES(payload),
      updated_at = CURRENT_TIMESTAMP
  `,
    [String(entryKey), text]
  );
}

export async function getPokedexEntry({ entryKey }) {
  const db = getDb();
  const [rows] = await db.execute(
    `SELECT entry_key, payload, UNIX_TIMESTAMP(updated_at) * 1000 AS updated_at_ms
     FROM rpg_pokedex WHERE entry_key = ? LIMIT 1`,
    [String(entryKey)]
  );
  const row = rows?.[0];
  if (!row) return null;
  let payload = null;
  try {
    payload = JSON.parse(String(row.payload || ""));
  } catch {
    payload = null;
  }
  return {
    entryKey: row.entry_key,
    payload,
    updatedAt: row.updated_at_ms == null ? null : Number(row.updated_at_ms),
  };
}

// The old rows are cumulative. Filtering by updated_at would count v8 wins
// whenever a returning trainer places first again.
function historyKey(challenge) {
  return `v9:${challenge}`;
}

export async function incrementLeaderboardHistory({ challenge, trainerId, trainerName }, connection) {
  const id = String(trainerId || "").trim();
  const name = String(trainerName || "").trim();
  const key = id || name;
  if (!key) return;
  const db = connection ?? getDb();
  await db.execute(
    `
    INSERT INTO rpg_leaderboard_history (challenge, trainer_id, trainer_name, wins)
    VALUES (?, ?, ?, 1)
    ON DUPLICATE KEY UPDATE
      wins = wins + 1,
      updated_at = CURRENT_TIMESTAMP
  `,
    [historyKey(challenge), key, name || null]
  );
}

// Lock each challenge's result date and count all tied winners in one transaction.
// A retry after a crash sees either the entire result or none of it.
export async function recordDatedWinners(challenge, { date, winners }) {
  if (!date || DateTime.fromISO(date, { zone: "UTC" }).toISODate() !== date) {
    throw new RangeError("Expected a result date in YYYY-MM-DD format.");
  }
  if (!winners?.length) return false;
  // Preserve the name fallback on boards that can omit the profile link.
  const allowName = ["speedtower", "safarizone", "roulette", "roulette_weekly"].includes(challenge);
  const unique = new Map();
  for (const { trainerId, trainerName } of winners) {
    const id = String(trainerId ?? "").trim() || (allowName ? String(trainerName ?? "").trim() : "");
    if (!id) throw new Error("Missing winner ID.");
    if (!unique.has(id)) unique.set(id, trainerName);
  }

  const marker = `${historyKey(challenge)}:last_day`;
  const connection = await getDb().getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute(
      `INSERT INTO rpg_leaderboards (challenge, payload) VALUES (?, '{}')
       ON DUPLICATE KEY UPDATE challenge = challenge`,
      [marker]
    );
    const [rows] = await connection.execute(
      "SELECT payload FROM rpg_leaderboards WHERE challenge = ? FOR UPDATE",
      [marker]
    );
    const lastDate = JSON.parse(rows[0].payload).date;
    const isNew = !lastDate || date > lastDate;
    if (isNew) {
      for (const [trainerId, trainerName] of unique) {
        await incrementLeaderboardHistory({ challenge, trainerId, trainerName }, connection);
      }
      await connection.execute(
        "UPDATE rpg_leaderboards SET payload = ? WHERE challenge = ?",
        [JSON.stringify({ date }), marker]
      );
    }
    await connection.commit();
    return isNew;
  } catch (err) {
    await connection.rollback().catch(() => {});
    throw err;
  } finally {
    connection.release();
  }
}

export async function getLeaderboardHistoryTop({ challenge, limit = 5 }) {
  const db = getDb();
  const capped = Number.isInteger(limit) && limit > 0 ? limit : 5;
  const [rows] = await db.execute(
    `
    SELECT trainer_id, trainer_name, wins
    FROM rpg_leaderboard_history
    WHERE challenge = ?
    ORDER BY wins DESC, trainer_id ASC
    LIMIT ${capped}
  `,
    [historyKey(challenge)]
  );
  return rows || [];
}
