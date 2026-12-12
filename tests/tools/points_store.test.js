import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock("../../db.js", () => ({ getDb: mocks.getDb }));

import { adjustPoints, awardPoints, initializePoints, listPointAdjustments, listWalletLeaderboard, PointsError, setPoints, transferPoints, walletBalance, withPointsTransaction } from "../../tools/points_store.js";

// A transactional fixture lets fault-injection tests observe balances and audits,
// rather than passing merely because rollback() was called.
function database() {
  let state = { wallets: {}, scores: {}, scoreNames: {}, adjustments: [], migrated: false };
  let snapshot;
  let fail;
  const key = (guild, user) => `${guild}:${user}`;
  const connection = {
    beginTransaction: vi.fn(async () => { snapshot = structuredClone(state); }),
    commit: vi.fn(async () => { snapshot = undefined; }),
    rollback: vi.fn(async () => { state = snapshot; snapshot = undefined; }),
    release: vi.fn(),
    execute: vi.fn(async (sql, params = []) => {
      const query = sql.replace(/\s+/g, " ").trim();
      if (fail?.(query, params)) throw new Error("injected database failure");
      if (query.startsWith("CREATE TABLE")) return [{}];
      if (query.includes("FROM information_schema")) return [[{}]];
      if (query.startsWith("INSERT INTO richard_role_settings") || query.startsWith("UPDATE points_wallets SET reached_order")) return [{ affectedRows: 1 }];
      if (query.startsWith("INSERT IGNORE INTO points_migrations")) {
        if (state.migrated) return [{ affectedRows: 0 }];
        state.migrated = true;
        return [{ affectedRows: 1 }];
      }
      if (query.startsWith("UPDATE shop_items")) return [{ affectedRows: 0 }];
      if (query.startsWith("SELECT balance FROM points_wallets")) {
        const balance = state.wallets[key(...params)];
        return [balance === undefined ? [] : [{ balance }]];
      }
      if (query.startsWith("INSERT IGNORE INTO points_wallets")) {
        state.wallets[key(...params)] ??= 0;
        return [{ affectedRows: 1 }];
      }
      if (query.startsWith("INSERT INTO points_wallets") && query.includes("SELECT guild_id")) {
        for (const [scoreKey, score] of Object.entries(state.scores)) {
          const [, guild, user] = scoreKey.split(":");
          state.wallets[key(guild, user)] = (state.wallets[key(guild, user)] || 0) + score;
        }
        return [{ affectedRows: 1 }];
      }
      if (query.startsWith("INSERT INTO points_wallets")) {
        const [guild, user, amount] = params;
        state.wallets[key(guild, user)] = (state.wallets[key(guild, user)] || 0) + amount;
        return [{ affectedRows: 1 }];
      }
      if (query.startsWith("UPDATE points_wallets SET balance = ?")) {
        const [balance, guild, user] = params;
        state.wallets[key(guild, user)] = balance;
        return [{ affectedRows: 1 }];
      }
      const source = /^INSERT INTO (loot_scores|trivia_scores|pokemon_scramble_scores) /.exec(query)?.[1];
      if (source) {
        const [guild, user, displayName, amount] = params;
        const scoreKey = `${source}:${guild}:${user}`;
        state.scores[scoreKey] = (state.scores[scoreKey] || 0) + amount;
        state.scoreNames[scoreKey] = displayName;
        return [{ affectedRows: 1 }];
      }
      if (query.startsWith("INSERT INTO points_adjustments")) {
        const [guild_id, actor_id, user_id, action, counterparty_id, amount, reason] = params;
        state.adjustments.push({ guild_id, actor_id, user_id, action, counterparty_id, amount, reason });
        return [{ affectedRows: 1 }];
      }
      if (query.includes("FROM points_adjustments")) {
        return [state.adjustments.filter(row => row.guild_id === params[0] && row.user_id === params[1]).reverse()];
      }
      throw new Error(`Unexpected query: ${query}`);
    }),
  };
  const pool = { execute: connection.execute, getConnection: vi.fn(async () => connection) };
  mocks.getDb.mockReturnValue(pool);
  return {
    pool, connection, state: () => state, failOn: predicate => { fail = predicate; },
    setWallet: (guild, user, amount) => { state.wallets[key(guild, user)] = amount; },
    setScore: (source, guild, user, amount) => { state.scores[`${source}:${guild}:${user}`] = amount; },
  };
}

beforeEach(() => vi.clearAllMocks());

const credit = overrides => ({ guildId: "g1", actorId: "staff", userId: "u1", action: "credit", amount: 5, reason: "Contest prize", ...overrides });
const transfer = overrides => ({ guildId: "g1", actorId: "staff", fromUserId: "u1", toUserId: "u2", amount: 5, reason: "Account recovery", ...overrides });
const reportedWinners = [
  { userId: "1001", displayName: "Commander MatTR" },
  { userId: "1002", displayName: "Vecna" },
  { userId: "1003", displayName: "Mightnare" },
  { userId: "1004", displayName: "ᶠₐᶜₑ" },
];
const multiWinnerSources = [
  { source: "loot", table: "loot_scores", points: 1 },
  { source: "trivia", table: "trivia_scores", points: 2 },
];

describe("current wallet leaderboard", () => {
  it("reads only the invoking guild's positive balances in the shared wallet tie order", async () => {
    const execute = vi.fn(async () => [[
      { user_id: "100", balance: "1200" },
      { user_id: "20", balance: "12" },
      { user_id: "300", balance: "12" },
      { user_id: "400", balance: "1" },
    ]]);
    const getConnection = vi.fn();
    mocks.getDb.mockReturnValue({ execute, getConnection });

    expect(await listWalletLeaderboard("g2")).toEqual([
      { userId: "100", balance: 1200 },
      { userId: "20", balance: 12 },
      { userId: "300", balance: 12 },
      { userId: "400", balance: 1 },
    ]);
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.any(String), ["g2"]);
    expect(execute.mock.lastCall[0].replace(/\s+/g, " ")).toContain(
      "FROM points_wallets WHERE guild_id = ? AND balance > 0 ORDER BY balance DESC, reached_order, CASE WHEN reached_order = 0 THEN updated_at END, CHAR_LENGTH(user_id), user_id LIMIT 10"
    );
    expect(getConnection).not.toHaveBeenCalled();
  });

  it.each([1, 25])("supports limit %s and an empty board", async limit => {
    const execute = vi.fn(async () => [[]]);
    mocks.getDb.mockReturnValue({ execute });
    expect(await listWalletLeaderboard("g1", limit)).toEqual([]);
    expect(execute.mock.lastCall[0]).toMatch(new RegExp(`LIMIT ${limit}$`));
  });

  it("rejects invalid guilds and limits before touching storage", async () => {
    mocks.getDb.mockClear();
    for (const guildId of [null, "", " ", "g".repeat(33)]) {
      await expect(listWalletLeaderboard(guildId)).rejects.toThrow(PointsError);
    }
    for (const limit of [0, -1, 26, 1.5, NaN, Infinity, "10", "1; DROP TABLE points_wallets"]) {
      await expect(listWalletLeaderboard("g1", limit)).rejects.toThrow(RangeError);
    }
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it("rejects a stored balance that cannot be represented safely", async () => {
    mocks.getDb.mockReturnValue({ execute: vi.fn(async () => [[{ user_id: "100", balance: "9007199254740993" }]]) });
    await expect(listWalletLeaderboard("g1")).rejects.toThrow("Points balance is outside the supported range");
  });
});

describe("shared points awards and startup migration", () => {
  it("sums awards from every activity into one wallet while keeping activity scores", async () => {
    const db = database();
    const winners = [{ userId: "u1", displayName: "User" }];
    await awardPoints({ guildId: "g1", source: "loot", winners });
    await awardPoints({ guildId: "g1", source: "trivia", winners, points: 5 });
    await awardPoints({ guildId: "g1", source: "scramble", winners });
    expect(await walletBalance("g1", "u1")).toBe(7);
    expect(await walletBalance("g2", "u1")).toBe(0);
    expect(db.state().scores).toEqual({ "loot_scores:g1:u1": 1, "trivia_scores:g1:u1": 5, "pokemon_scramble_scores:g1:u1": 1 });
  });

  it.each(multiWinnerSources)("credits every $source winner once per call, including Unicode names and repeat wins", async ({ source, table, points }) => {
    const db = database();
    for (const [index, winner] of reportedWinners.entries()) {
      db.setWallet("g1", winner.userId, 10 + index);
      db.setScore(table, "g1", winner.userId, 20 + index);
    }
    db.setWallet("g2", reportedWinners[0].userId, 99);
    db.setScore(table, "g2", reportedWinners[0].userId, 88);

    const winners = [...reportedWinners].reverse();
    await awardPoints({ guildId: "g1", source, winners: [...winners, winners[0]], points });
    for (const [index, winner] of reportedWinners.entries()) {
      expect(await walletBalance("g1", winner.userId)).toBe(10 + index + points);
      expect(db.state().scores[`${table}:g1:${winner.userId}`]).toBe(20 + index + points);
    }
    await awardPoints({ guildId: "g1", source, winners: [...reportedWinners, reportedWinners[1]], points });

    for (const [index, winner] of reportedWinners.entries()) {
      const scoreKey = `${table}:g1:${winner.userId}`;
      expect(await walletBalance("g1", winner.userId)).toBe(10 + index + 2 * points);
      expect(db.state().scores[scoreKey]).toBe(20 + index + 2 * points);
      expect(db.state().scoreNames[scoreKey]).toBe(winner.displayName);
    }
    expect(await walletBalance("g2", reportedWinners[0].userId)).toBe(99);
    expect(db.state().scores[`${table}:g2:${reportedWinners[0].userId}`]).toBe(88);
    const scoreWrites = db.connection.execute.mock.calls.filter(([sql]) => sql.startsWith(`INSERT INTO ${table}`));
    expect(scoreWrites).toHaveLength(8);
    expect(db.connection.commit).toHaveBeenCalledTimes(2);
    expect(db.connection.release).toHaveBeenCalledTimes(2);
  });

  it.each(multiWinnerSources.flatMap(source => [1, 3].flatMap(winnerIndex => ["score", "wallet"].map(stage => ({
    ...source, winnerIndex, stage, failedName: reportedWinners[winnerIndex].displayName,
  })))))("rolls back every $source winner when saving $failedName's $stage fails", async ({ source, table, points, winnerIndex, stage }) => {
    const db = database();
    for (const [index, winner] of reportedWinners.entries()) {
      db.setWallet("g1", winner.userId, 10 + index);
      db.setScore(table, "g1", winner.userId, 20 + index);
    }
    db.setWallet("g2", reportedWinners[0].userId, 99);
    db.setScore(table, "g2", reportedWinners[0].userId, 88);
    const previous = structuredClone(db.state());
    const failedTable = stage === "score" ? table : "points_wallets";
    db.failOn((query, params) => query.startsWith(`INSERT INTO ${failedTable}`)
      && params[1] === reportedWinners[winnerIndex].userId);

    await expect(awardPoints({ guildId: "g1", source, winners: [...reportedWinners].reverse(), points })).rejects.toThrow("injected database failure");

    expect(db.state()).toEqual(previous);
    expect(db.connection.rollback).toHaveBeenCalledOnce();
    expect(db.connection.commit).not.toHaveBeenCalled();
    expect(db.connection.release).toHaveBeenCalledOnce();
    const walletWrites = db.connection.execute.mock.calls.filter(([sql]) => sql.startsWith("INSERT INTO points_wallets"));
    expect(walletWrites).toHaveLength(winnerIndex + (stage === "wallet" ? 1 : 0));
  });

  it.each([
    { label: "an emoji at the 128-character boundary", displayName: `${"x".repeat(127)}😀discarded`, expected: `${"x".repeat(127)}😀` },
    { label: "an unpaired high surrogate", displayName: "Commander\uD800 MatTR", expected: "Commander\uFFFD MatTR" },
    { label: "an unpaired low surrogate", displayName: "\uDC00ᶠₐᶜₑ", expected: "\uFFFDᶠₐᶜₑ" },
  ])("stores a valid Unicode display name with $label", async ({ displayName, expected }) => {
    const db = database();
    await awardPoints({ guildId: "g1", source: "trivia", winners: [{ userId: "1001", displayName }], points: 2 });
    expect(db.state().scoreNames["trivia_scores:g1:1001"]).toBe(expected);
    expect(await walletBalance("g1", "1001")).toBe(2);
    expect(db.state().scores["trivia_scores:g1:1001"]).toBe(2);
  });

  it("rolls back the leaderboard as well as the wallet if an award cannot finish", async () => {
    const db = database();
    db.failOn(query => query.startsWith("INSERT INTO points_wallets"));
    await expect(awardPoints({ guildId: "g1", source: "trivia", winners: [{ userId: "u1" }], points: 5 })).rejects.toThrow("injected");
    expect(db.state().scores).toEqual({});
    expect(db.state().wallets).toEqual({});
    expect(db.connection.commit).not.toHaveBeenCalled();
    expect(db.connection.release).toHaveBeenCalledOnce();
  });

  it("deduplicates winners and validates the source and award before touching storage", async () => {
    const db = database();
    await awardPoints({ guildId: "g1", source: "loot", winners: [{ userId: "u1" }, { userId: "u1" }] });
    expect(await walletBalance("g1", "u1")).toBe(1);
    db.pool.getConnection.mockClear();
    for (const source of ["__proto__", "constructor", "unknown"]) {
      await expect(awardPoints({ guildId: "g1", source, winners: [] })).rejects.toThrow("Unknown points source");
    }
    for (const points of [-1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(awardPoints({ guildId: "g1", source: "loot", winners: [{ userId: "u1" }], points })).rejects.toThrow();
    }
    await awardPoints({ guildId: "g1", source: "loot", winners: [] });
    expect(db.pool.getConnection).not.toHaveBeenCalled();
  });

  it("seeds existing scores once and never recreates points after a restart or score reset", async () => {
    const db = database();
    db.setScore("loot_scores", "g1", "u1", 5);
    db.setScore("trivia_scores", "g1", "u1", 10);
    db.setScore("pokemon_scramble_scores", "g2", "u1", 2);
    expect(await initializePoints()).toBe(true);
    expect(await walletBalance("g1", "u1")).toBe(15);
    expect(await walletBalance("g2", "u1")).toBe(2);
    await adjustPoints(credit({ action: "debit", amount: 3, reason: "Penalty" }));
    db.setScore("loot_scores", "g1", "u1", 0);
    expect(await initializePoints()).toBe(false);
    expect(await walletBalance("g1", "u1")).toBe(12);
  });

  it("rolls back the migration marker and seed together so failed startup can retry", async () => {
    const db = database();
    db.setScore("loot_scores", "g1", "u1", 5);
    db.failOn(query => query.startsWith("UPDATE shop_items"));
    await expect(initializePoints()).rejects.toThrow("injected");
    expect(db.state().migrated).toBe(false);
    expect(db.state().wallets).toEqual({});
    db.failOn(() => false);
    expect(await initializePoints()).toBe(true);
    expect(await walletBalance("g1", "u1")).toBe(5);
  });
});

describe("staff points adjustments and account transfers", () => {
  it("sets an exact balance and audits the actual positive or negative change", async () => {
    const db = database();
    db.setScore("loot_scores", "g1", "u1", 30);
    db.setWallet("g1", "u1", 5);
    const target = { guildId: "g1", actorId: "staff", userId: "u1", reason: "Balance correction" };
    expect(await setPoints({ ...target, amount: 12 })).toEqual({ balance: 12, previousBalance: 5, delta: 7 });
    expect(await setPoints({ ...target, amount: 2 })).toEqual({ balance: 2, previousBalance: 12, delta: -10 });
    expect(await setPoints({ ...target, amount: 0 })).toEqual({ balance: 0, previousBalance: 2, delta: -2 });
    expect(db.state().scores).toEqual({ "loot_scores:g1:u1": 30 });
    expect(db.state().adjustments.map(({ action, amount, reason }) => ({ action, amount, reason }))).toEqual([
      { action: "set_credit", amount: 7, reason: "Balance correction" },
      { action: "set_debit", amount: 10, reason: "Balance correction" },
      { action: "set_debit", amount: 2, reason: "Balance correction" },
    ]);
  });

  it("records a no-op set without pretending points were awarded", async () => {
    const db = database();
    const reason = "x".repeat(500);
    expect(await setPoints({ guildId: "g1", actorId: "staff", userId: "u1", amount: 0, reason })).toEqual({ balance: 0, previousBalance: 0, delta: 0 });
    expect(db.state().adjustments).toEqual([expect.objectContaining({ action: "set_unchanged", amount: 0, reason })]);
  });

  it("validates set targets and reasons before opening a transaction", async () => {
    const db = database();
    const target = { guildId: "g1", actorId: "staff", userId: "u1", reason: "Correction" };
    for (const amount of [-1, 0.5, 1_000_001, "5", NaN]) {
      await expect(setPoints({ ...target, amount })).rejects.toBeInstanceOf(PointsError);
    }
    for (const reason of ["", " ", null, "x".repeat(501)]) {
      await expect(setPoints({ ...target, amount: 0, reason })).rejects.toBeInstanceOf(PointsError);
    }
    expect(db.pool.getConnection).not.toHaveBeenCalled();
  });

  it("rolls back an exact balance set if its audit cannot be saved", async () => {
    const db = database();
    db.setWallet("g1", "u1", 20);
    db.failOn(query => query.startsWith("INSERT INTO points_adjustments"));
    await expect(setPoints({ guildId: "g1", actorId: "staff", userId: "u1", amount: 0, reason: "Correction" })).rejects.toThrow("injected");
    expect(await walletBalance("g1", "u1")).toBe(20);
    expect(db.state().adjustments).toEqual([]);
  });

  it("credits and debits only the wallet with an actor and reason audit", async () => {
    const db = database();
    db.setScore("loot_scores", "g1", "u1", 30);
    expect(await adjustPoints(credit())).toEqual({ balance: 5 });
    expect(await adjustPoints(credit({ action: "debit", amount: 2, reason: "Rule violation" }))).toEqual({ balance: 3 });
    expect(db.state().scores).toEqual({ "loot_scores:g1:u1": 30 });
    expect(await listPointAdjustments("g1", "u1")).toEqual([
      expect.objectContaining({ action: "debit", actor_id: "staff", amount: 2, reason: "Rule violation" }),
      expect.objectContaining({ action: "credit", actor_id: "staff", amount: 5, reason: "Contest prize" }),
    ]);
    expect(await listPointAdjustments("g2", "u1")).toEqual([]);
  });

  it("rejects invalid amounts and missing reasons before opening a transaction", async () => {
    const db = database();
    for (const amount of [0, -1, 0.5, 1_000_001, "5", NaN]) await expect(adjustPoints(credit({ amount }))).rejects.toBeInstanceOf(PointsError);
    for (const reason of ["", "  ", null, "x".repeat(501)]) await expect(adjustPoints(credit({ reason }))).rejects.toBeInstanceOf(PointsError);
    await expect(adjustPoints(credit({ action: "reset" }))).rejects.toBeInstanceOf(PointsError);
    await expect(adjustPoints(credit({ actorId: "" }))).rejects.toBeInstanceOf(PointsError);
    expect(db.pool.getConnection).not.toHaveBeenCalled();
  });

  it("does not create a negative balance or an audit for insufficient funds", async () => {
    const db = database();
    db.setWallet("g1", "u1", 2);
    await expect(adjustPoints(credit({ action: "debit" }))).rejects.toThrow("enough points");
    expect(await walletBalance("g1", "u1")).toBe(2);
    expect(db.state().adjustments).toEqual([]);
  });

  it("rolls back a staff balance change when its audit cannot be saved", async () => {
    const db = database();
    db.setWallet("g1", "u1", 10);
    db.failOn(query => query.startsWith("INSERT INTO points_adjustments"));
    await expect(adjustPoints(credit())).rejects.toThrow("injected");
    expect(await walletBalance("g1", "u1")).toBe(10);
    expect(db.state().adjustments).toEqual([]);
  });

  it("locks accounts in the same order, conserves points, and records both sides", async () => {
    const db = database();
    db.setWallet("g1", "u2", 20);
    db.setWallet("g1", "u1", 2);
    expect(await transferPoints(transfer({ fromUserId: "u2", toUserId: "u1" }))).toEqual({ amount: 5, fromBalance: 15, toBalance: 7 });
    expect(db.connection.execute.mock.calls.filter(([sql]) => sql.includes("FOR UPDATE")).map(([, params]) => params[1])).toEqual(["u1", "u2"]);
    expect(db.state().adjustments).toEqual([
      expect.objectContaining({ user_id: "u2", action: "transfer_out", counterparty_id: "u1", amount: 5 }),
      expect.objectContaining({ user_id: "u1", action: "transfer_in", counterparty_id: "u2", amount: 5 }),
    ]);
  });

  it("transfers all points even when a wallet exceeds the fixed adjustment limit", async () => {
    const db = database();
    db.setWallet("g1", "u1", 1_000_005);
    expect(await transferPoints(transfer({ amount: "all" }))).toEqual({ amount: 1_000_005, fromBalance: 0, toBalance: 1_000_005 });
    expect(await walletBalance("g1", "u1")).toBe(0);
    await expect(transferPoints(transfer({ amount: "all" }))).rejects.toThrow("enough points");
    expect(await walletBalance("g1", "u2")).toBe(1_000_005);
  });

  it("rolls back both transfer legs if the destination or audit fails", async () => {
    const db = database();
    db.setWallet("g1", "u1", 10);
    db.setWallet("g1", "u2", 2);
    db.failOn((query, params) => query.startsWith("UPDATE points_wallets") && params[2] === "u2");
    await expect(transferPoints(transfer())).rejects.toThrow("injected");
    expect(await walletBalance("g1", "u1")).toBe(10);
    expect(await walletBalance("g1", "u2")).toBe(2);
    db.failOn((query, params) => query.startsWith("INSERT INTO points_adjustments") && params[3] === "transfer_in");
    await expect(transferPoints(transfer())).rejects.toThrow("injected");
    expect(await walletBalance("g1", "u1")).toBe(10);
    expect(await walletBalance("g1", "u2")).toBe(2);
    expect(db.state().adjustments).toEqual([]);
  });

  it("rejects self-transfer and overflow without altering either wallet", async () => {
    const db = database();
    db.setWallet("g1", "u1", 10);
    db.setWallet("g1", "u2", Number.MAX_SAFE_INTEGER);
    await expect(transferPoints(transfer({ toUserId: "u1" }))).rejects.toThrow("different members");
    await expect(transferPoints(transfer())).rejects.toThrow("supported points limit");
    await expect(adjustPoints(credit({ userId: "u2" }))).rejects.toThrow("supported points limit");
    expect(await walletBalance("g1", "u1")).toBe(10);
    expect(await walletBalance("g1", "u2")).toBe(Number.MAX_SAFE_INTEGER);
    expect(db.state().adjustments).toEqual([]);
  });

  it("releases a connection even when beginning a transaction fails", async () => {
    const db = database();
    db.connection.beginTransaction.mockRejectedValueOnce(new Error("cannot begin"));
    await expect(withPointsTransaction(async () => {})).rejects.toThrow("cannot begin");
    expect(db.connection.release).toHaveBeenCalledOnce();
  });
});
