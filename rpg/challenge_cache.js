// Keep only parsed public results and their original timestamps in memory.
// Each RPG client has a fixed set of tabs. The DB stores individual views.
import { logger } from "../shared/logger.js";
import { tppcTime } from "./ranking_time.js";
import { getLeaderboard, upsertLeaderboard } from "./storage.js";

const byClient = new WeakMap();

function cacheFor(client) {
  if (!byClient.has(client)) byClient.set(client, { views: new Map(), pending: new Map() });
  return byClient.get(client);
}

function fresh(entry, now, ttlMs, valid) {
  return entry?.updatedAt >= now.startOf("day").toMillis() && entry.updatedAt <= now.toMillis()
    && now.toMillis() - entry.updatedAt < ttlMs && valid(entry.payload);
}

function cacheError(operation, challenge, error) {
  // Cache availability should not decide whether a live, validated card is usable.
  logger.warn("rpg.challenge.cache_failed", { operation, challenge, code: error?.code });
}

async function fetchViews(client, page, started) {
  const html = page.fetchOptions
    ? await client.fetchPage(page.url, page.fetchOptions)
    : await client.fetchPage(page.url);
  const updatedAt = Date.now();
  const rollover = !started.hasSame(tppcTime(updatedAt), "day");
  if (rollover && !page.allowUncachedRollover) throw new Error("TPPC day changed while fetching standings.");

  const source = page.prepare ? page.prepare(html) : html;
  const results = new Map();
  const failures = new Map();
  for (const [key, parse] of Object.entries(page.parsers)) {
    // A missing section must not break a valid sibling or overwrite its last good data.
    try {
      results.set(key, { payload: parse(source), updatedAt });
    } catch (error) {
      failures.set(key, error);
    }
  }
  return { results, failures, rollover };
}

export function rememberStandings(client, challenge, rows) {
  cacheFor(client).views.set(challenge, { payload: { rows }, updatedAt: Date.now() });
}

export async function loadChallengeView(client, page, challenge, valid, ttlMs = 5 * 60_000) {
  const { views, pending } = cacheFor(client);
  const memory = views.get(challenge);
  if (fresh(memory, tppcTime(), ttlMs, valid)) return memory;

  let cached;
  try {
    cached = await getLeaderboard({ challenge });
  } catch (error) {
    cacheError("read", challenge, error);
  }
  const now = tppcTime();
  // A sibling may have refreshed this tab while we were reading the database.
  const current = views.get(challenge);
  if (fresh(current, now, ttlMs, valid)) return current;
  if (fresh(cached, now, ttlMs, valid)) {
    views.set(challenge, cached);
    return cached;
  }

  const key = now.toISODate() + ":" + page.url;
  if (!pending.has(key)) {
    pending.set(key, fetchViews(client, page, now).finally(() => pending.delete(key)));
  }
  const { results, failures, rollover } = await pending.get(key);
  if (failures.has(challenge)) throw failures.get(challenge);
  const result = results.get(challenge);
  if (!valid(result?.payload)) throw new Error(`Missing challenge result for ${challenge}.`);
  if (rollover || views.get(challenge) === result) return result;
  for (const [name, entry] of results) views.set(name, entry);
  try {
    await upsertLeaderboard({ challenge, payload: result.payload });
  } catch (error) {
    cacheError("write", challenge, error);
  }
  return result;
}
