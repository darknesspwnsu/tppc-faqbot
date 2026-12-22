// Pure, synchronous state transitions for the host-driven White Elephant game.
// Gift ownership is canonical; player holdings and frozen gifts are derived.

const MIN_PLAYERS = 2;
const MAX_PLAYERS = 25;
const MAX_PRIZE_LENGTH = 100;

export function createWhiteElephantState({ playerIds, prizes, stealLimit = 3 } = {}) {
  if (!Array.isArray(playerIds) || playerIds.length < MIN_PLAYERS || playerIds.length > MAX_PLAYERS) {
    throw new Error(`White Elephant needs ${MIN_PLAYERS}–${MAX_PLAYERS} players.`);
  }
  if (playerIds.some((id) => typeof id !== "string" || !id.trim())) {
    throw new Error("Every player needs a nonempty user ID.");
  }
  const playerOrder = playerIds.map((id) => id.trim());
  if (new Set(playerOrder).size !== playerOrder.length) {
    throw new Error("Each player can appear only once.");
  }
  if (!Array.isArray(prizes) || prizes.length !== playerOrder.length) {
    throw new Error("Provide exactly one prize for each player.");
  }
  const labels = prizes.map((prize) => {
    if (typeof prize !== "string" || /[\r\n\u2028\u2029]/u.test(prize)) {
      throw new Error("Each prize must be a single line of text.");
    }
    const label = prize.trim();
    if (!label || label.length > MAX_PRIZE_LENGTH) {
      throw new Error(`Each prize must contain 1–${MAX_PRIZE_LENGTH} characters.`);
    }
    return label;
  });
  if (!Number.isInteger(stealLimit) || stealLimit < 1 || stealLimit > 10) {
    throw new Error("The steal limit must be a whole number from 1 to 10.");
  }

  return {
    phase: "draft",
    playerOrder,
    gifts: labels.map((label, index) => ({ id: index + 1, label, ownerId: null, stealCount: 0 })),
    stealLimit,
    scheduledIndex: 0,
    actorId: null,
    justLostGiftId: null,
    revision: 0,
    history: [],
    disclosedGiftIds: [],
  };
}

function gameplaySnapshot(state) {
  return {
    phase: state.phase,
    scheduledIndex: state.scheduledIndex,
    actorId: state.actorId,
    justLostGiftId: state.justLostGiftId,
    gifts: state.gifts.map((gift) => ({ ...gift })),
  };
}

function restoreGameplay(state, snapshot) {
  state.phase = snapshot.phase;
  state.scheduledIndex = snapshot.scheduledIndex;
  state.actorId = snapshot.actorId;
  state.justLostGiftId = snapshot.justLostGiftId;
  state.gifts = snapshot.gifts.map((gift) => ({ ...gift }));
}

// Validate the prospective transition before committing any gameplay changes.
function validateGameplay(state, snapshot) {
  const { playerOrder } = state;
  const owners = new Set();
  const giftIds = new Set();
  if (snapshot.gifts.length !== playerOrder.length) {
    throw new Error("The number of gifts must match the number of players.");
  }
  for (const gift of snapshot.gifts) {
    if (!Number.isInteger(gift.id) || gift.id < 1 || gift.id > playerOrder.length || giftIds.has(gift.id)) {
      throw new Error("Every gift must have its own box number.");
    }
    giftIds.add(gift.id);
    if (!Number.isInteger(gift.stealCount) || gift.stealCount < 0 || gift.stealCount > state.stealLimit) {
      throw new Error("A gift has an invalid steal count.");
    }
    if (gift.ownerId !== null) {
      if (!playerOrder.includes(gift.ownerId) || owners.has(gift.ownerId)) {
        throw new Error("Each player can hold only one gift.");
      }
      owners.add(gift.ownerId);
    } else if (gift.stealCount !== 0) {
      throw new Error("A wrapped gift cannot have been stolen.");
    }
  }
  if (!Number.isInteger(snapshot.scheduledIndex) || snapshot.scheduledIndex < 0 || snapshot.scheduledIndex > playerOrder.length) {
    throw new Error("The current turn is invalid.");
  }

  if (snapshot.phase === "running") {
    const startedPlayers = playerOrder.slice(0, snapshot.scheduledIndex + 1);
    if (snapshot.scheduledIndex >= playerOrder.length || !startedPlayers.includes(snapshot.actorId) || owners.has(snapshot.actorId)) {
      throw new Error("The current player must be waiting for a gift.");
    }
    if (owners.size !== snapshot.scheduledIndex || startedPlayers.some((id) => id !== snapshot.actorId && !owners.has(id))) {
      throw new Error("Finish the current replacement chain before advancing the turn.");
    }
    if (playerOrder.slice(snapshot.scheduledIndex + 1).some((id) => owners.has(id))) {
      throw new Error("A player cannot receive a gift before their turn.");
    }
  } else if (snapshot.phase === "completed") {
    if (owners.size !== playerOrder.length || snapshot.scheduledIndex !== playerOrder.length || snapshot.actorId !== null) {
      throw new Error("The game can finish only when everyone has one gift.");
    }
  } else if (snapshot.phase === "draft") {
    if (owners.size || snapshot.scheduledIndex !== 0 || snapshot.actorId !== null) {
      throw new Error("Start the game before assigning gifts.");
    }
  } else {
    throw new Error("The game is in an invalid phase.");
  }
}

function requireRunning(state) {
  if (!state || state.phase !== "running") {
    throw new Error("There is no running White Elephant game.");
  }
  validateGameplay(state, state);
}

function commitMove(state, before, next, action) {
  validateGameplay(state, next);
  restoreGameplay(state, next);
  state.history.push({ action: { ...action }, before });
  state.revision += 1;
  return action;
}

export function startGame(state) {
  if (!state || state.phase !== "draft") {
    throw new Error("Only a game in setup can be started.");
  }
  validateGameplay(state, state);
  const next = gameplaySnapshot(state);
  next.phase = "running";
  next.actorId = state.playerOrder[0];
  validateGameplay(state, next);
  restoreGameplay(state, next);
  state.revision += 1;
  return { kind: "start", actorId: state.actorId };
}

export function openGift(state, boxId) {
  requireRunning(state);
  if (!Number.isInteger(boxId) || boxId < 1 || boxId > state.gifts.length) {
    throw new Error(`Choose a box number from 1 to ${state.gifts.length}.`);
  }
  const gift = state.gifts.find((entry) => entry.id === boxId);
  if (gift.ownerId !== null) {
    throw new Error(`Box #${boxId} has already been opened.`);
  }

  const before = gameplaySnapshot(state);
  const next = gameplaySnapshot(state);
  next.gifts.find((entry) => entry.id === boxId).ownerId = state.actorId;
  next.justLostGiftId = null;
  next.scheduledIndex += 1;
  const completed = next.scheduledIndex === state.playerOrder.length;
  next.phase = completed ? "completed" : "running";
  next.actorId = completed ? null : state.playerOrder[next.scheduledIndex];
  const action = { kind: "open", actorId: state.actorId, giftId: gift.id, label: gift.label, completed };
  const result = commitMove(state, before, next, action);
  if (!state.disclosedGiftIds.includes(gift.id)) state.disclosedGiftIds.push(gift.id);
  return result;
}

export function legalStealTargets(state) {
  if (!state || state.phase !== "running") return [];
  return state.gifts.filter((gift) =>
    gift.ownerId !== null &&
    gift.ownerId !== state.actorId &&
    gift.stealCount < state.stealLimit &&
    gift.id !== state.justLostGiftId
  );
}

export function stealGift(state, ownerId) {
  requireRunning(state);
  if (!state.playerOrder.includes(ownerId)) {
    throw new Error("Choose a player in this game to steal from.");
  }
  const gift = state.gifts.find((entry) => entry.ownerId === ownerId);
  if (!gift) {
    throw new Error("That player does not have a gift to steal.");
  }
  if (gift.id === state.justLostGiftId) {
    throw new Error("You cannot immediately steal back the gift you just lost.");
  }
  if (gift.stealCount >= state.stealLimit) {
    throw new Error("That gift is frozen and cannot be stolen.");
  }

  const before = gameplaySnapshot(state);
  const next = gameplaySnapshot(state);
  const nextGift = next.gifts.find((entry) => entry.id === gift.id);
  nextGift.ownerId = state.actorId;
  nextGift.stealCount += 1;
  next.actorId = ownerId;
  next.justLostGiftId = gift.id;
  const action = {
    kind: "steal",
    actorId: state.actorId,
    fromId: ownerId,
    giftId: gift.id,
    label: gift.label,
    frozen: nextGift.stealCount >= state.stealLimit,
  };
  return commitMove(state, before, next, action);
}

export function undoMove(state) {
  if (!state || !Array.isArray(state.history) || state.history.length === 0) {
    throw new Error("There is no move to undo.");
  }
  const entry = state.history[state.history.length - 1];
  validateGameplay(state, entry.before);
  restoreGameplay(state, entry.before);
  state.history.pop();
  state.revision += 1;
  return { kind: "undo", action: { ...entry.action }, actorId: state.actorId };
}
