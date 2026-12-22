import { describe, it, expect, vi } from "vitest";
import { MessageFlags } from "discord.js";
import { registerWhiteElephant, __testables } from "../../games/white_elephant.js";
import { createWhiteElephantState, startGame, openGift, undoMove } from "../../games/white_elephant_state.js";

const HOST = "900";
const PLAYERS = ["101", "102", "103"];
const PRIZES = ["GoldenBreloom F 1088", "DarkTyranitar (?) 353", "SECRET-GIFT-THREE"];
let harnessCounter = 0;

function json(value) {
  return JSON.stringify(value);
}

function harness({ players = PLAYERS, prizes = PRIZES, stealLimit = 3 } = {}) {
  const commands = new Map();
  const components = new Map();
  const slash = new Map();
  const register = (name, handler) => commands.set(name, handler);
  register.slash = (definition, handler) => slash.set(definition.name, { definition, handler });
  register.component = (prefix, handler) => components.set(prefix, handler);
  registerWhiteElephant(register);

  const publicPayloads = [];
  const sentMessages = new Map();
  let serial = 0;
  const channel = {
    id: "white-elephant-channel",
    send: vi.fn(async (payload) => {
      publicPayloads.push(payload);
      const message = {
        id: `board-${++serial}`,
        edit: vi.fn(async (updated) => {
          publicPayloads.push(updated);
          return message;
        }),
      };
      sentMessages.set(message.id, message);
      return message;
    }),
    messages: { fetch: vi.fn(async (id) => sentMessages.get(id)) },
  };
  const guild = {
    id: `white-elephant-ui-guild-${++harnessCounter}`,
    members: {
      fetch: vi.fn(async ({ user }) => new Map(user.map((id) => [id, {
        id,
        displayName: `Player ${id}`,
        user: { id, bot: false },
      }]))),
    },
  };
  const client = {
    channels: {
      cache: new Map([[channel.id, channel]]),
      fetch: vi.fn(async () => channel),
    },
  };

  function interaction(overrides = {}) {
    const item = {
      guildId: guild.id,
      guild,
      channel,
      channelId: channel.id,
      client,
      user: { id: HOST, bot: false },
      id: `interaction-${++serial}`,
      member: { permissions: { has: () => false } },
      isModalSubmit: () => false,
      isButton: () => false,
      deferred: false,
      replied: false,
      ...overrides,
    };
    item.reply = vi.fn(async () => { item.replied = true; });
    item.deferReply = vi.fn(async () => { item.deferred = true; });
    item.editReply = vi.fn(async () => { item.replied = true; });
    item.followUp = vi.fn(async () => {});
    item.showModal = vi.fn(async () => {});
    item.deferUpdate = vi.fn(async () => { item.deferred = true; });
    item.update = vi.fn(async () => {});
    return item;
  }

  async function beginSetup() {
    const start = interaction({
      options: {
        getString: (name) => name === "players" ? players.map((id) => `<@${id}>`).join(" ") : "listed",
        getInteger: () => stealLimit,
      },
    });
    await slash.get("whiteelephant").handler({ interaction: start });
    expect(start.showModal).toHaveBeenCalledOnce();
    const customId = start.showModal.mock.calls[0][0].toJSON().custom_id;
    return { start, customId };
  }

  async function setup(rawPrizes = prizes.join("\n")) {
    const { start, customId } = await beginSetup();
    const submit = interaction({
      customId,
      isModalSubmit: () => true,
      fields: { getTextInputValue: () => rawPrizes },
    });
    await components.get("we_setup:")({ interaction: submit });
    return { start, submit, customId };
  }

  async function run(rest, { userId = HOST, channelId = channel.id, admin = false, commandName = "!we" } = {}) {
    const message = {
      id: `command-${++serial}`,
      guildId: guild.id,
      guild,
      channel,
      channelId,
      client,
      author: { id: userId, bot: false },
      member: { permissions: { has: () => admin } },
      createdTimestamp: Date.now(),
      content: `${commandName} ${rest}`,
      reply: vi.fn(async (payload) => { publicPayloads.push(payload); }),
      delete: vi.fn(async () => {}),
    };
    await commands.get(commandName)({ message, rest });
    return message;
  }

  const publicText = () => json(publicPayloads);
  return { channel, client, guild, commands, components, slash, interaction, beginSetup, setup, run, publicPayloads, publicText };
}

describe("white elephant host UI", () => {
  it("shows the configured steal limit through canonical rules and framework aliases", async () => {
    const game = harness({ stealLimit: 1 });
    await game.setup();
    await game.run("start");
    const canonicalRules = await game.run("rules", { userId: "101" });
    expect(json(canonicalRules.reply.mock.calls)).toContain("steal **1**");
    const aliasRules = await game.run("", { userId: "101", commandName: "!werules" });
    expect(json(aliasRules.reply.mock.calls)).toContain("steal **1**");
    const aliasHelp = await game.run("", { userId: "101", commandName: "!wehelp" });
    expect(json(aliasHelp.reply.mock.calls)).toContain("White Elephant · help");
    const aliasStatus = await game.run("", { userId: "101", commandName: "!westatus" });
    expect(json(aliasStatus.reply.mock.calls)).toContain("<@101>");
    for (const prize of PRIZES) expect(game.publicText()).not.toContain(prize);
  });

  it("keeps an invalid prize count private and never posts a partial game", async () => {
    const game = harness();
    const { submit } = await game.setup("PRIVATE-PRIZE\nONLY-TWO");
    expect(game.channel.send).not.toHaveBeenCalled();
    expect(submit.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
    expect(json(submit.reply.mock.calls)).toContain("exactly 3");
    await game.run("start");
    expect(game.publicText()).not.toContain("PRIVATE-PRIZE");
    expect(game.publicText()).not.toContain("ONLY-TWO");
  });

  it("reviews the draft privately and starts a public board without hidden prizes", async () => {
    const game = harness();
    const { submit } = await game.setup();
    expect(game.channel.send).not.toHaveBeenCalled();
    expect(json(submit.editReply.mock.calls)).toContain(PRIZES[0]);
    await game.run("status", { userId: "102" });
    for (const prize of PRIZES) expect(game.publicText()).not.toContain(prize);
    await game.run("start");
    expect(game.channel.send).toHaveBeenCalled();
    expect(game.publicText()).toContain("<@101>");
    for (const prize of PRIZES) expect(game.publicText()).not.toContain(prize);
  });

  it("lets players read status but reserves moves for the host or admins in the game channel", async () => {
    const game = harness();
    await game.setup();
    await game.run("start");
    const intruder = await game.run("open 1", { userId: "101" });
    expect(json(intruder.reply.mock.calls)).toMatch(/host|admin|permission/i);
    const wrongChannel = await game.run("open 1", { channelId: "another-channel" });
    expect(json(wrongChannel.reply.mock.calls)).toContain("white-elephant-channel");
    expect(game.publicText()).not.toContain(PRIZES[0]);
    const status = await game.run("status", { userId: "102" });
    expect(status.reply).toHaveBeenCalled();
    await game.run("open 1", { userId: "777", admin: true });
    expect(game.publicText()).toContain(PRIZES[0]);
  });

  it("passes the decision to a theft victim and rejects an immediate takeback", async () => {
    const game = harness();
    await game.setup();
    await game.run("start");
    await game.run("open 1");
    await game.run("steal <@101>");
    const rejected = await game.run("steal <@102>");
    expect(json(rejected.reply.mock.calls)).toMatch(/back|just|immediate/i);
    await game.run("open 2");
    const status = await game.run("status");
    expect(json(status.reply.mock.calls)).toContain("<@103>");
    expect(game.publicText()).toContain(PRIZES[0]);
    expect(game.publicText()).toContain(PRIZES[1]);
    expect(game.publicText()).not.toContain(PRIZES[2]);
    await game.run("history", { userId: "103" });
    expect(game.publicText()).not.toContain(PRIZES[2]);
  });

  it("rejects stealing a frozen gift even after the immediate victim opens a replacement", async () => {
    const game = harness({ stealLimit: 1 });
    await game.setup();
    await game.run("start");
    await game.run("open 1");
    await game.run("steal <@101>");
    await game.run("open 2");
    const rejected = await game.run("steal <@102>");
    expect(json(rejected.reply.mock.calls)).toMatch(/frozen|locked|limit/i);
    expect(game.publicText()).not.toContain(PRIZES[2]);
    await game.run("open 3");
    const results = await game.run("results", { userId: "101" });
    expect(json(results.reply.mock.calls)).toContain(PRIZES[2]);
  });

  it("finishes with one gift each and undo reopens the final decision without hiding a revealed gift", async () => {
    const game = harness({ players: PLAYERS.slice(0, 2), prizes: PRIZES.slice(0, 2) });
    await game.setup();
    await game.run("start");
    await game.run("open 1");
    await game.run("open 2");
    const results = await game.run("results");
    expect(json(results.reply.mock.calls)).toContain(PRIZES[0]);
    expect(json(results.reply.mock.calls)).toContain(PRIZES[1]);
    await game.run("undo");
    const status = await game.run("status");
    expect(json(status.reply.mock.calls)).toContain(PRIZES[1]);
    expect(json(status.reply.mock.calls)).toMatch(/known|revealed/i);
    const unfinishedResults = await game.run("results");
    expect(json(unfinishedResults.reply.mock.calls)).toContain("after everyone has one gift");
    await game.run("open 2");
    const finalResults = await game.run("results");
    expect(json(finalResults.reply.mock.calls)).toContain(PRIZES[1]);
  });

  it("rejects concurrent moves based on a stale decision instead of opening for the next player", async () => {
    const game = harness();
    await game.setup();
    await game.run("start");
    const commands = await Promise.all([game.run("open 1"), game.run("open 2")]);
    expect(game.publicText()).toContain(PRIZES[0]);
    expect(game.publicText()).not.toContain(PRIZES[1]);
    expect(json(commands.flatMap((message) => message.reply.mock.calls))).toMatch(/changed|stale|again|updated/i);
  });

  it("keeps a delayed status refresh from racing a host move", async () => {
    const game = harness();
    await game.setup();
    await game.run("start");
    const boardMessage = await game.channel.send.mock.results[0].value;
    let finishEdit;
    boardMessage.edit.mockImplementationOnce(() => new Promise((resolve) => {
      finishEdit = () => resolve(boardMessage);
    }));
    const pendingStatus = game.run("status", { userId: "102" });
    await vi.waitFor(() => expect(typeof finishEdit).toBe("function"));
    const blocked = await game.run("open 1");
    expect(json(blocked.reply.mock.calls)).toMatch(/recorded|updat|wait/i);
    expect(game.publicText()).not.toContain(PRIZES[0]);
    finishEdit();
    await pendingStatus;
    await game.run("open 1");
    expect(game.publicText()).toContain(PRIZES[0]);
  });

  it("cancels without disclosing wrapped prizes or declaring final results", async () => {
    const game = harness();
    await game.setup();
    await game.run("start");
    await game.run("open 1");
    await game.run("cancel");
    const undo = await game.run("undo");
    expect(json(undo.reply.mock.calls)).toMatch(/cancelled|cancel/i);
    const results = await game.run("results", { userId: "102" });
    expect(json(results.reply.mock.calls)).toContain("cancelled");
    expect(game.publicText()).not.toContain(PRIZES[1]);
    expect(game.publicText()).not.toContain(PRIZES[2]);
  });

  it("guards host controls and refuses controls from a previous decision", async () => {
    const game = harness();
    await game.setup();
    await game.run("start");
    const board = game.channel.send.mock.calls[0][0];
    const boardMessage = await game.channel.send.mock.results[0].value;
    const openControl = board.components[0].toJSON().components[0].custom_id;
    const playerClick = game.interaction({
      customId: openControl,
      user: { id: "101" },
      message: { id: boardMessage.id },
      values: ["1"],
    });
    await game.components.get("we:control:")({ interaction: playerClick });
    expect(json(playerClick.reply.mock.calls)).toMatch(/host\/admin/i);
    expect(game.publicText()).not.toContain(PRIZES[0]);

    const hostClick = game.interaction({ customId: openControl, message: { id: boardMessage.id }, values: ["1"] });
    await game.components.get("we:control:")({ interaction: hostClick });
    expect(hostClick.deferReply).toHaveBeenCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
    expect(game.publicText()).toContain(PRIZES[0]);
    const staleClick = game.interaction({ customId: openControl, message: { id: boardMessage.id }, values: ["2"] });
    await game.components.get("we:control:")({ interaction: staleClick });
    expect(json(staleClick.reply.mock.calls)).toMatch(/turn changed|current board/i);
    expect(game.publicText()).not.toContain(PRIZES[1]);
  });

  it("rejects a bot participant privately before publishing a draft", async () => {
    const game = harness();
    game.guild.members.fetch.mockResolvedValueOnce(new Map(PLAYERS.map((id) => [id, {
      id, user: { id, bot: id === "102" },
    }])));
    const { submit } = await game.setup();
    expect(json(submit.editReply.mock.calls)).toMatch(/bots cannot play/i);
    expect(game.channel.send).not.toHaveBeenCalled();
    await game.run("start");
    for (const prize of PRIZES) expect(game.publicText()).not.toContain(prize);
  });

  it("rejects a setup submission from a different host without consuming the valid host's form", async () => {
    const game = harness();
    const { customId } = await game.beginSetup();
    const intruder = game.interaction({
      customId,
      user: { id: "888" },
      isModalSubmit: () => true,
      fields: { getTextInputValue: () => "INTRUDER-A\nINTRUDER-B\nINTRUDER-C" },
    });
    await game.components.get("we_setup:")({ interaction: intruder });
    expect(intruder.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
    expect(json(intruder.reply.mock.calls)).toMatch(/another host|expired/i);
    const valid = game.interaction({
      customId,
      isModalSubmit: () => true,
      fields: { getTextInputValue: () => PRIZES.join("\n") },
    });
    await game.components.get("we_setup:")({ interaction: valid });
    expect(json(valid.editReply.mock.calls)).toContain(PRIZES[0]);
    expect(game.channel.send).not.toHaveBeenCalled();
  });

  it("rejects an older setup superseded while its member lookup was pending", async () => {
    const game = harness();
    const oldForm = await game.beginSetup();
    let finishLookup;
    game.guild.members.fetch.mockImplementationOnce(({ user }) => new Promise((resolve) => {
      finishLookup = () => resolve(new Map(user.map((id) => [id, { id, user: { id, bot: false } }])));
    }));
    const oldSubmit = game.interaction({
      customId: oldForm.customId,
      isModalSubmit: () => true,
      fields: { getTextInputValue: () => PRIZES.join("\n") },
    });
    const pendingSubmission = game.components.get("we_setup:")({ interaction: oldSubmit });
    await vi.waitFor(() => expect(game.guild.members.fetch).toHaveBeenCalledOnce());
    const newForm = await game.beginSetup();
    finishLookup();
    await pendingSubmission;
    expect(json(oldSubmit.editReply.mock.calls)).toMatch(/replaced|expired/i);
    expect(game.channel.send).not.toHaveBeenCalled();

    const newSubmit = game.interaction({
      customId: newForm.customId,
      isModalSubmit: () => true,
      fields: { getTextInputValue: () => "NEW-A\nNEW-B\nNEW-C" },
    });
    await game.components.get("we_setup:")({ interaction: newSubmit });
    expect(json(newSubmit.editReply.mock.calls)).toContain("NEW-A");
    await game.run("start");
    await game.run("open 1");
    expect(game.publicText()).toContain("NEW-A");
    for (const prize of PRIZES) expect(game.publicText()).not.toContain(prize);
  });
});

describe("white elephant embed boundaries", () => {
  function expectFits(payload) {
    for (const builder of payload.embeds) {
      const embed = builder.toJSON();
      expect(embed.title?.length ?? 0).toBeLessThanOrEqual(256);
      expect(embed.description?.length ?? 0).toBeLessThanOrEqual(4096);
      expect(embed.footer?.text?.length ?? 0).toBeLessThanOrEqual(2048);
      expect(embed.fields?.length ?? 0).toBeLessThanOrEqual(25);
      for (const field of embed.fields ?? []) {
        expect(field.name.length).toBeLessThanOrEqual(256);
        expect(field.value.length).toBeLessThanOrEqual(1024);
      }
      const characters = (embed.title?.length ?? 0) + (embed.description?.length ?? 0) +
        (embed.footer?.text?.length ?? 0) + (embed.author?.name?.length ?? 0) +
        (embed.fields ?? []).reduce((sum, field) => sum + field.name.length + field.value.length, 0);
      expect(characters).toBeLessThanOrEqual(6000);
    }
    expect(payload.components?.length ?? 0).toBeLessThanOrEqual(5);
    for (const row of payload.components ?? []) {
      const data = row.toJSON();
      for (const component of data.components) {
        expect(component.custom_id.length).toBeLessThanOrEqual(100);
        expect(component.options?.length ?? 0).toBeLessThanOrEqual(25);
        for (const option of component.options ?? []) {
          expect(option.label.length).toBeLessThanOrEqual(100);
          expect(option.description?.length ?? 0).toBeLessThanOrEqual(100);
        }
      }
    }
  }

  it("fits Discord limits for 25 players, maximum labels and previously revealed wrapped gifts", () => {
    const state = Object.assign(createWhiteElephantState({
      playerIds: Array.from({ length: 25 }, (_, i) => String(100000000000000000n + BigInt(i))),
      prizes: Array.from({ length: 25 }, (_, i) => `${i}`.padEnd(100, "*")),
    }), { hostId: HOST, gameId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
    expectFits(__testables.setupPayload(state));
    startGame(state);
    expectFits(__testables.boardPayload(state));
    for (let i = 1; i <= 25; i++) openGift(state, i);
    expectFits(__testables.boardPayload(state));
    for (let i = 1; i <= 25; i++) undoMove(state);
    const knownBoard = __testables.boardPayload(state);
    expect(json(knownBoard)).toMatch(/Previously revealed/);
    expectFits(knownBoard);
  });

  it("uses stable numbered gifts for identical labels without exposing them on a draft board", () => {
    const state = Object.assign(createWhiteElephantState({
      playerIds: PLAYERS,
      prizes: ["DUPLICATE-GIFT", "DUPLICATE-GIFT", "LAST-SECRET"],
    }), { hostId: HOST, gameId: "draft-game" });
    const review = __testables.setupPayload(state);
    expect(json(review)).toContain("Matching prize descriptions");
    expect(json(review)).toContain("#1");
    expect(json(review)).toContain("#2");
    const publicBoard = __testables.boardPayload(state, { interactive: false });
    expect(json(publicBoard)).not.toContain("DUPLICATE-GIFT");
    expect(json(publicBoard)).not.toContain("LAST-SECRET");
    expectFits(review);
    expectFits(publicBoard);
  });
});
