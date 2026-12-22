import { describe, expect, it } from "vitest";
import {
  createWhiteElephantState,
  startGame,
  openGift,
  stealGift,
  undoMove,
  legalStealTargets,
} from "../../games/white_elephant_state.js";

function createGame(playerIds = ["matt", "aurey", "nony", "cyensux"], options = {}) {
  return createWhiteElephantState({
    playerIds,
    prizes: playerIds.map((_, index) => `Prize ${index + 1}`),
    ...options,
  });
}

function runningGame(playerIds, options) {
  const game = createGame(playerIds, options);
  startGame(game);
  return game;
}

function expectRejectedWithoutChanges(game, action) {
  const before = structuredClone(game);
  expect(action).toThrow();
  expect(game).toEqual(before);
}

function holdings(game) {
  return Object.fromEntries(game.gifts.filter((gift) => gift.ownerId).map((gift) => [gift.ownerId, gift.id]));
}

describe("white elephant setup", () => {
  it("starts as a draft with stable gift numbers and no assignments", () => {
    const game = createGame(["matt", "aurey"], { prizes: ["GoldenBreloom F 1088", "DarkTyranitar (?) 353"] });

    expect(game).toMatchObject({
      phase: "draft",
      playerOrder: ["matt", "aurey"],
      stealLimit: 3,
      scheduledIndex: 0,
      actorId: null,
      justLostGiftId: null,
      revision: 0,
      history: [],
      disclosedGiftIds: [],
    });
    expect(game.gifts).toEqual([
      { id: 1, label: "GoldenBreloom F 1088", ownerId: null, stealCount: 0 },
      { id: 2, label: "DarkTyranitar (?) 353", ownerId: null, stealCount: 0 },
    ]);
  });

  it("allows identical prize labels as distinct physical gifts", () => {
    const game = runningGame(["matt", "aurey"], { prizes: ["GoldenPonyta F 4", "GoldenPonyta F 4"] });
    openGift(game, 1);
    openGift(game, 2);

    expect(game.gifts.map((gift) => [gift.id, gift.label, gift.ownerId])).toEqual([
      [1, "GoldenPonyta F 4", "matt"],
      [2, "GoldenPonyta F 4", "aurey"],
    ]);
  });

  it.each([[], ["matt"], Array.from({ length: 26 }, (_, index) => `player${index}`), ["matt", "matt"]].map((playerIds) => ({ playerIds })))(
    "rejects an invalid or duplicate participant list: $playerIds",
    ({ playerIds }) => {
      expect(() => createGame(playerIds)).toThrow();
    }
  );

  it("accepts the maximum participant count", () => {
    const playerIds = Array.from({ length: 25 }, (_, index) => `player${index}`);
    expect(createGame(playerIds).gifts).toHaveLength(25);
  });

  it.each([[], ["Only one prize"], ["One", "Two", "Three"]].map((prizes) => ({ prizes })))(
    "requires exactly one prize per player: $prizes",
    ({ prizes }) => {
      expect(() => createGame(["matt", "aurey"], { prizes })).toThrow();
    }
  );

  it.each(["", "   ", "Line one\nLine two", "Line one\rLine two", "x".repeat(101)])(
    "rejects an empty, multiline, or oversized prize",
    (prize) => {
      expect(() => createGame(["matt", "aurey"], { prizes: [prize, "Valid prize"] })).toThrow();
    }
  );

  it("accepts a prize label at the length limit", () => {
    expect(createGame(["matt", "aurey"], { prizes: ["x".repeat(100), "Other prize"] }).gifts[0].label).toHaveLength(100);
  });

  it.each([0, -1, 1.5, 11, Number.NaN, Number.POSITIVE_INFINITY])("rejects invalid steal limit %s", (stealLimit) => {
    expect(() => createGame(undefined, { stealLimit })).toThrow();
  });

  it.each([1, 10])("accepts steal limit %s", (stealLimit) => {
    expect(createGame(undefined, { stealLimit }).stealLimit).toBe(stealLimit);
  });
});

describe("white elephant decisions and turn order", () => {
  it("locks play until start and starts the first scheduled participant", () => {
    const game = createGame();
    expectRejectedWithoutChanges(game, () => openGift(game, 1));
    expectRejectedWithoutChanges(game, () => stealGift(game, "aurey"));

    expect(startGame(game)).toMatchObject({ kind: "start", actorId: "matt" });
    expect(game).toMatchObject({ phase: "running", actorId: "matt", scheduledIndex: 0 });
    expectRejectedWithoutChanges(game, () => startGame(game));
  });

  it("gives the displaced owner a response before the next scheduled turn", () => {
    const game = runningGame();
    expect(openGift(game, 1)).toMatchObject({ kind: "open", actorId: "matt", giftId: 1, label: "Prize 1", completed: false });
    expect(game).toMatchObject({ actorId: "aurey", scheduledIndex: 1 });

    expect(stealGift(game, "matt")).toMatchObject({ kind: "steal", actorId: "aurey", fromId: "matt", giftId: 1, frozen: false });
    expect(game).toMatchObject({ actorId: "matt", scheduledIndex: 1, justLostGiftId: 1 });
    expect(holdings(game)).toEqual({ aurey: 1 });

    openGift(game, 2);
    expect(game).toMatchObject({ actorId: "nony", scheduledIndex: 2, justLostGiftId: null });
    expect(holdings(game)).toEqual({ aurey: 1, matt: 2 });
  });

  it("rejects immediate takeback without changing ownership, counters, history, or revision", () => {
    const game = runningGame();
    openGift(game, 1);
    stealGift(game, "matt");

    expect(legalStealTargets(game)).toEqual([]);
    expectRejectedWithoutChanges(game, () => stealGift(game, "aurey"));
  });

  it("allows the same gift and participant to be stolen from again later in the same chain", () => {
    const game = runningGame();
    openGift(game, 1);
    openGift(game, 2);
    stealGift(game, "matt"); // Nony takes gift 1.
    stealGift(game, "aurey"); // Matt takes gift 2.
    stealGift(game, "nony"); // Aurey takes gift 1.
    stealGift(game, "matt"); // Nony takes gift 2.

    expect(game).toMatchObject({ actorId: "matt", scheduledIndex: 2 });
    expect(legalStealTargets(game).map((gift) => gift.id)).toContain(1);
    stealGift(game, "aurey"); // Matt takes gift 1; Aurey loses a second gift this chain.

    expect(game).toMatchObject({ actorId: "aurey", scheduledIndex: 2 });
    expect(game.gifts[0]).toMatchObject({ ownerId: "matt", stealCount: 3 });
    openGift(game, 3);
    expect(game).toMatchObject({ actorId: "cyensux", scheduledIndex: 3 });
  });

  it("freezes a gift on its third lifetime steal and rejects a fourth", () => {
    const game = runningGame();
    openGift(game, 1);
    stealGift(game, "matt");
    openGift(game, 2);
    stealGift(game, "aurey");
    openGift(game, 3);

    expect(stealGift(game, "nony")).toMatchObject({ giftId: 1, frozen: true });
    expect(game.gifts[0]).toMatchObject({ ownerId: "cyensux", stealCount: 3 });
    expect(legalStealTargets(game).map((gift) => gift.id)).not.toContain(1);
    expectRejectedWithoutChanges(game, () => stealGift(game, "cyensux"));
    expect(openGift(game, 4)).toMatchObject({ actorId: "nony", completed: true });
  });

  it("uses the configured lifetime steal limit", () => {
    const game = runningGame(undefined, { stealLimit: 1 });
    openGift(game, 1);
    expect(stealGift(game, "matt")).toMatchObject({ frozen: true });
    openGift(game, 2);
    expect(legalStealTargets(game).map((gift) => gift.id)).toEqual([2]);
    expectRejectedWithoutChanges(game, () => stealGift(game, "aurey"));
  });

  it.each([0, -1, 1.5, 99, Number.NaN, Number.POSITIVE_INFINITY])("rejects invalid box %s without mutation", (boxId) => {
    const game = runningGame();
    expectRejectedWithoutChanges(game, () => openGift(game, boxId));
  });

  it("rejects an already allocated gift and invalid or giftless holders", () => {
    const game = runningGame();
    openGift(game, 1);
    expectRejectedWithoutChanges(game, () => openGift(game, 1));
    expectRejectedWithoutChanges(game, () => stealGift(game, "unknown"));
    expectRejectedWithoutChanges(game, () => stealGift(game, "aurey"));
    expectRejectedWithoutChanges(game, () => stealGift(game, "nony"));
  });
});

describe("white elephant transcript chains", () => {
  it("handles Farfetchd moving twice in one chain and ends with one gift each", () => {
    const playerIds = ["matt", "aurey", "melock", "weseta", "evenergize", "quantum", "face", "nony", "cyensux", "level3", "darkness", "straw"];
    const prizes = ["Breloom", "Tyranitar", "Gabite", "Chikorita", "Ponyta", "Chimchar", "Mudkip", "Farfetchd", "Mewtwo", "Cranidos", "Ponyta", "Haxorus"];
    const game = runningGame(playerIds, { prizes });

    openGift(game, 1); // Matt.
    stealGift(game, "matt"); // Aurey.
    openGift(game, 2); // Matt's replacement.
    openGift(game, 3); // Melock.
    openGift(game, 4); // Weseta.
    openGift(game, 5); // Evenergize.
    openGift(game, 6); // Quantum.
    stealGift(game, "aurey"); // Face takes Breloom.
    stealGift(game, "matt"); // Aurey takes Tyranitar.
    openGift(game, 7); // Matt takes Mudkip.
    stealGift(game, "aurey"); // Nony takes Tyranitar.
    openGift(game, 8); // Aurey takes Farfetchd.

    expect(game.actorId).toBe("cyensux");
    stealGift(game, "aurey"); // Cyensux takes Farfetchd.
    stealGift(game, "nony"); // Aurey freezes Tyranitar.
    expect(game.gifts[1]).toMatchObject({ ownerId: "aurey", stealCount: 3 });
    expect(legalStealTargets(game).map((gift) => gift.id)).toContain(8);
    stealGift(game, "cyensux"); // Nony takes Farfetchd in the same chain.
    expect(game.gifts[7]).toMatchObject({ ownerId: "nony", stealCount: 2 });
    expect(game.actorId).toBe("cyensux");
    openGift(game, 9); // Cyensux takes Mewtwo.

    openGift(game, 10); // Level 3.
    stealGift(game, "nony"); // Darkness freezes Farfetchd.
    openGift(game, 11); // Nony takes a distinct second Ponyta gift.
    stealGift(game, "cyensux"); // Straw takes Mewtwo.
    stealGift(game, "face"); // Cyensux freezes Breloom.
    expect(openGift(game, 12)).toMatchObject({ actorId: "face", completed: true });

    expect(game).toMatchObject({ phase: "completed", actorId: null, scheduledIndex: 12 });
    expect(holdings(game)).toEqual({
      cyensux: 1, aurey: 2, melock: 3, weseta: 4, evenergize: 5, quantum: 6,
      matt: 7, darkness: 8, straw: 9, level3: 10, nony: 11, face: 12,
    });
    expect(new Set(game.gifts.map((gift) => gift.ownerId)).size).toBe(12);
    expect(game.gifts.filter((gift) => gift.stealCount === 3).map((gift) => gift.id)).toEqual([1, 2, 8]);
    expectRejectedWithoutChanges(game, () => openGift(game, 1));
    expectRejectedWithoutChanges(game, () => stealGift(game, "face"));
  });

  it("finishes on the final opening without a bonus round for the first player", () => {
    const game = runningGame(["matt", "aurey"]);
    openGift(game, 1);
    stealGift(game, "matt");
    expect(openGift(game, 2)).toMatchObject({ actorId: "matt", completed: true });

    expect(game).toMatchObject({ phase: "completed", actorId: null, scheduledIndex: 2 });
    expect(holdings(game)).toEqual({ aurey: 1, matt: 2 });
    expectRejectedWithoutChanges(game, () => stealGift(game, "aurey"));
  });
});

describe("white elephant corrections", () => {
  it("restores ownership, actor, schedule, and steal count when undoing a steal", () => {
    const game = runningGame();
    openGift(game, 1);
    const beforeSteal = structuredClone(game);
    const action = stealGift(game, "matt");
    const revisionBeforeUndo = game.revision;

    expect(undoMove(game)).toMatchObject({ kind: "undo", action, actorId: "aurey" });
    expect(game.gifts).toEqual(beforeSteal.gifts);
    expect(game).toMatchObject({ actorId: "aurey", scheduledIndex: 1, justLostGiftId: null, phase: "running" });
    expect(game.history).toEqual(beforeSteal.history);
    expect(game.revision).toBeGreaterThan(revisionBeforeUndo);
  });

  it("restores the pending theft chain when undoing a replacement opening", () => {
    const game = runningGame();
    openGift(game, 1);
    stealGift(game, "matt");
    openGift(game, 2);
    undoMove(game);

    expect(game).toMatchObject({ actorId: "matt", scheduledIndex: 1, justLostGiftId: 1, phase: "running" });
    expect(game.gifts[1].ownerId).toBeNull();
    expect(game.disclosedGiftIds).toContain(2);
    expectRejectedWithoutChanges(game, () => stealGift(game, "aurey"));
    openGift(game, 3);
    expect(game).toMatchObject({ actorId: "nony", scheduledIndex: 2 });
    expect(game.gifts[1].ownerId).toBeNull();
  });

  it("can undo the final opening while retaining the already disclosed prize", () => {
    const game = runningGame(["matt", "aurey"]);
    openGift(game, 1);
    openGift(game, 2);
    const completedRevision = game.revision;
    undoMove(game);

    expect(game).toMatchObject({ phase: "running", actorId: "aurey", scheduledIndex: 1, justLostGiftId: null });
    expect(game.gifts[1].ownerId).toBeNull();
    expect(game.disclosedGiftIds).toEqual(expect.arrayContaining([1, 2]));
    expect(game.revision).toBeGreaterThan(completedRevision);
    expect(game.history).toHaveLength(1);

    const revisionAfterUndo = game.revision;
    expect(openGift(game, 2)).toMatchObject({ completed: true });
    expect(game.revision).toBeGreaterThan(revisionAfterUndo);
    expect(game.disclosedGiftIds.filter((id) => id === 2)).toHaveLength(1);
  });

  it("unfreezes a gift when undoing its third steal", () => {
    const game = runningGame();
    openGift(game, 1);
    stealGift(game, "matt");
    openGift(game, 2);
    stealGift(game, "aurey");
    openGift(game, 3);
    stealGift(game, "nony");
    undoMove(game);

    expect(game).toMatchObject({ actorId: "cyensux", scheduledIndex: 3 });
    expect(game.gifts[0]).toMatchObject({ ownerId: "nony", stealCount: 2 });
    expect(legalStealTargets(game).map((gift) => gift.id)).toContain(1);
  });

  it("rejects undo without a recorded move", () => {
    const game = createGame();
    expectRejectedWithoutChanges(game, () => undoMove(game));
    startGame(game);
    expectRejectedWithoutChanges(game, () => undoMove(game));
  });
});
