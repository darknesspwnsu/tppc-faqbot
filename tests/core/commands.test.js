import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MessageFlags } from "discord.js";

vi.mock("../../auth.js", () => ({
  isAdminOrPrivileged: vi.fn(() => false),
}));

vi.mock("../../shared/metrics.js", () => ({
  metrics: { increment: vi.fn(), incrementExternalFetch: vi.fn(), incrementSchedulerRun: vi.fn() },
}));

vi.mock("../../configs/command_exposure.js", () => ({
  DEFAULT_EXPOSURE: "bang",
  DEFAULT_SLASH_EXPOSURE: "on",
  COMMAND_EXPOSURE_BY_GUILD: {
    g1: { ping: "q", bangoff: "off", "trivia.main": "off", "loot.main": "q" },
    g2: { ping: "off", clam: "off", yap: "off", "points.leaderboard": "off" },
  },
  SLASH_EXPOSURE_BY_GUILD: {
    g1: { slashoff: "off" },
  },
  COMMAND_CHANNEL_POLICY_BY_GUILD: {
    g3: {
      ping: { allow: ["c-allowed"], silent: false },
      "pokemon_scramble.main": { allow: ["c-allowed"], silent: false },
      "points.leaderboard": { allow: ["c-allowed"], silent: false },
    },
  },
}));

vi.mock("../../trades/trades.js", () => ({ registerTrades: vi.fn() }));
vi.mock("../../tools/tools.js", () => ({ registerTools: vi.fn() }));
vi.mock("../../info/info.js", () => ({ registerInfo: vi.fn() }));
vi.mock("../../verification/verification.js", () => ({ registerVerification: vi.fn() }));
vi.mock("../../contests/contests.js", () => ({ registerContests: vi.fn() }));
vi.mock("../../games/games.js", () => ({ registerGames: vi.fn() }));
vi.mock("../../toybox.js", () => ({ registerToybox: vi.fn() }));
vi.mock("../../tools/rarity.js", () => ({ handleRarityInteraction: vi.fn(async () => null) }));
vi.mock("../../rpg/pokedex.js", () => ({
  handlePokedexInteraction: vi.fn(async () => null),
  registerPokedex: vi.fn(),
}));

import { buildCommandRegistry } from "../../commands.js";
import { isAdminOrPrivileged } from "../../auth.js";
import { registerInfo } from "../../info/info.js";
import { registerTrades } from "../../trades/trades.js";
import { registerTools } from "../../tools/tools.js";
import { registerToybox } from "../../toybox.js";
import { handleRarityInteraction } from "../../tools/rarity.js";
import { handlePokedexInteraction } from "../../rpg/pokedex.js";

function makeMessage({ guildId = "g1", channelId = "c1", content = "" } = {}) {
  return {
    guildId,
    channelId,
    content,
    reply: vi.fn(async () => ({})),
  };
}

function lastCall(mockFn) {
  return mockFn.mock.calls[mockFn.mock.calls.length - 1] || [];
}

function makeBypassMessage({ guildId = "g0", ...opts } = {}) {
  return {
    ...makeMessage({ guildId, ...opts }),
    guild: guildId ? { id: guildId } : null,
    author: { id: "u1", bot: false },
  };
}

describe("commands registry", () => {
  it("preserves a multiline list after a newline or tab command separator", async () => {
    const handler = vi.fn(async () => {});
    registerTrades.mockImplementation(register => register.expose({ logicalId: "shuffle", name: "shuffle", handler }));
    const reg = buildCommandRegistry({});
    for (const content of ["!shuffle\nAlice Smith\nBob", "!shuffle\tAlice Smith\nBob"]) {
      await reg.dispatchMessage(makeMessage({ guildId: "g0", content }));
      expect(handler).toHaveBeenLastCalledWith(expect.objectContaining({ rest: "Alice Smith\nBob" }));
    }
  });
  beforeEach(() => {
    vi.clearAllMocks();
    registerTrades.mockReset();
    registerTools.mockReset();
    registerToybox.mockReset();
    isAdminOrPrivileged.mockReturnValue(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  describe("public leaderboard shortcuts", () => {
    function setup() {
      const handlers = Object.fromEntries(["walletleaderboard", "trivia", "pokeword", "loot", "yap"].map(name => [name, vi.fn()]));
      const hook = vi.fn();
      registerTools.mockImplementation(register => {
        register.listener(hook);
        for (const [name, logicalId] of [
          ["walletleaderboard", "points.leaderboard"], ["trivia", "trivia.main"],
          ["pokeword", "pokemon_scramble.main"], ["loot", "loot.main"],
        ]) register.expose({ name, logicalId, handler: handlers[name] });
        register("!count", handlers.yap, "", { aliases: ["!activity", "!yap"] });
      });
      return { registry: buildCommandRegistry({}), handlers, hook };
    }

    function click(customId, guildId = "g0") {
      vi.stubEnv("ALLOWED_CHANNEL_IDS", "");
      const interaction = {
        customId, guildId, guild: { id: guildId }, channelId: "c1", user: { id: "reader" },
        message: { createdTimestamp: Date.now() },
        isButton: () => true,
        deferReply: vi.fn(async () => { interaction.deferred = true; }),
        reply: vi.fn(), editReply: vi.fn(), update: vi.fn(),
      };
      return interaction;
    }

    it("declines a retired leaderboard shortcut without invoking the command or passive listeners", async () => {
      const { registry, handlers, hook } = setup();
      const interaction = click("lb_nav:trivia:5");
      await registry.dispatchInteraction(interaction);
      expect(handlers.trivia).not.toHaveBeenCalled();
      expect(hook).not.toHaveBeenCalled();
      expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
      expect(interaction.update).not.toHaveBeenCalled();
    });

    it.each([
      ["lb_retry", false], ["rpginfo_retry", false],
      ["lb_retry", true], ["rpginfo_retry", true],
    ])("preserves the original audience for %s with private = %s", async (prefix, isPrivate) => {
      vi.stubEnv("RPG_USERNAME", "test");
      vi.stubEnv("RPG_PASSWORD", "test");
      const { registry, hook } = setup();
      const interaction = click(prefix + ":help");
      interaction.message.flags = { has: flag => isPrivate && flag === MessageFlags.Ephemeral };
      interaction.deferUpdate = vi.fn(async () => { interaction.replied = true; });
      interaction.followUp = vi.fn();
      await registry.dispatchInteraction(interaction);
      expect(hook).not.toHaveBeenCalled();
      expect(interaction.followUp).toHaveBeenCalledWith(expect.objectContaining({
        content: expect.stringContaining("options"),
      }));
      expect(interaction.followUp.mock.calls[0][0].flags).toBe(isPrivate ? MessageFlags.Ephemeral : undefined);
    });

    it.each(["g2", "g3"])("declines retired size form submissions in %s", async guildId => {
      const { registry, handlers, hook } = setup();
      const interaction = click("lb_nav:points:size", guildId);
      interaction.isButton = () => false;
      interaction.isModalSubmit = () => true;
      interaction.fields = { getTextInputValue: () => "7" };
      await registry.dispatchInteraction(interaction);

      expect(handlers.walletleaderboard).not.toHaveBeenCalled();
      expect(hook).not.toHaveBeenCalled();
      expect(interaction.deferReply).not.toHaveBeenCalled();
      expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.any(String), flags: MessageFlags.Ephemeral }));
    });

    it.each([
      ["!LB 3", "3"], ["!lb points", ""], ["!lb POINTS 25", "25"],
    ])("routes %s to the wallet board without changing the message", async (content, rest) => {
      const { registry, handlers, hook } = setup();
      const message = makeMessage({ guildId: "g0", content });
      const result = await registry.dispatchMessage(message);

      expect(handlers.walletleaderboard).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        message, cmd: "!walletleaderboard", rest,
      }));
      expect(handlers.walletleaderboard.mock.lastCall[0].message).toBe(message);
      expect(message.content).toBe(content);
      expect(hook).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message, isCommand: true, commandName: "!walletleaderboard" }));
      expect(result).toMatchObject({ ok: true, executed: true, exposeLogicalId: "points.leaderboard" });
    });

    it.each(["!lb", "!LB   ", "!leaderboard", "!ld", "!leader"])("shows the short guide for bare %s without reading a leaderboard", async content => {
      const { registry, handlers } = setup();
      const message = makeMessage({ guildId: "g0", content });
      await registry.dispatchMessage(message);

      expect(message.reply).toHaveBeenCalledExactlyOnceWith(
        "Use `!lb yap` for the message count leaderboard, or `!lb points` for the Spectreon Points leaderboard.\n" +
        "For the full list of leaderboard options (including how to check RPG leaderboards), run `!lb help`."
      );
      for (const handler of Object.values(handlers)) expect(handler).not.toHaveBeenCalled();
    });

    it.each(["trivia", "pokeword", "loot"])("routes %s through its existing command handler", async (game) => {
      const { registry, handlers, hook } = setup();
      for (const [suffix, rest] of [["", "lb"], ["\t3", "lb 3"]]) {
        const content = `!LB ${game.toUpperCase()}${suffix}`;
        const message = makeMessage({ guildId: "g0", content });
        await registry.dispatchMessage(message);
        expect(handlers[game]).toHaveBeenLastCalledWith(expect.objectContaining({ message, cmd: `!${game}`, rest }));
        expect(handlers[game].mock.lastCall[0].message).toBe(message);
        expect(message.content).toBe(content);
      }
      expect(handlers[game]).toHaveBeenCalledTimes(2);
      expect(handlers.walletleaderboard).not.toHaveBeenCalled();
      expect(hook).toHaveBeenCalledTimes(2);
    });

    it.each([
      ["!lb yap", "lb"], ["!LB YAP overall", "lb overall"],
      ["!lb count", "lb"], ["!LB COUNT overall", "lb overall"],
    ])("routes %s through the existing Yap alias", async (content, rest) => {
      const { registry, handlers, hook } = setup();
      const message = makeMessage({ guildId: "g0", content });
      const result = await registry.dispatchMessage(message);

      expect(handlers.yap).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message, cmd: "!yap", rest }));
      expect(handlers.yap.mock.lastCall[0].message).toBe(message);
      expect(message.content).toBe(content);
      expect(result).toMatchObject({ ok: true, canonicalCmd: "!count", exposeLogicalId: null });
      expect(hook).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message, isCommand: true, commandName: "!yap" }));
    });

    it.each([
      ["g1", "trivia", "!trivia", "lb", "exposure_off"],
      ["g1", "loot", "!loot", "lb", "wrong_prefix"],
      ["g3", "pokeword", "!pokeword", "lb", "channel_blocked"],
      ["g2", "points", "!walletleaderboard", "", "exposure_off"],
      ["g3", "points", "!walletleaderboard", "", "channel_blocked"],
      ["g2", "yap", "!yap", "lb", "exposure_off"],
      ["g2", "count", "!yap", "lb", "exposure_off"],
    ])("keeps target access rules in %s for %s, including dry runs", async (guildId, source, target, rest, reason) => {
      const { registry, handlers, hook } = setup();
      for (const dryRun of [false, true]) {
        const directMessage = { ...makeMessage({ guildId, content: `${target} ${rest}` }), __dryRun: dryRun };
        const shortcutMessage = { ...makeMessage({ guildId, content: `!lb ${source}` }), __dryRun: dryRun };
        const direct = await registry.dispatchMessage(directMessage);
        const shortcut = await registry.dispatchMessage(shortcutMessage);
        expect(shortcut).toEqual(direct);
        expect(shortcut).toMatchObject({ ok: false, executed: false, reason, dryRun });
        expect(shortcutMessage.reply.mock.calls).toEqual(directMessage.reply.mock.calls);
      }
      for (const handler of Object.values(handlers)) expect(handler).not.toHaveBeenCalled();
      expect(hook).toHaveBeenCalledTimes(2);
    });

    it("preflights the target without running handlers or hooks during a successful dry run", async () => {
      const { registry, handlers, hook } = setup();
      const result = await registry.dispatchMessage({ ...makeMessage({ guildId: "g0", content: "!lb trivia 3" }), __dryRun: true });
      expect(result).toMatchObject({ ok: true, executed: false, reason: "dry_run_ok", cmd: "!trivia", exposeLogicalId: "trivia.main" });
      expect(handlers.trivia).not.toHaveBeenCalled();
      expect(hook).not.toHaveBeenCalled();
    });

    it.each(["yap", "count"])("preflights the %s alias without running handlers or hooks during a successful dry run", async source => {
      const { registry, handlers, hook } = setup();
      const result = await registry.dispatchMessage({ ...makeMessage({ guildId: "g0", content: `!lb ${source} overall` }), __dryRun: true });
      expect(result).toMatchObject({ ok: true, executed: false, reason: "dry_run_ok", cmd: "!yap", canonicalCmd: "!count" });
      expect(handlers.yap).not.toHaveBeenCalled();
      expect(hook).not.toHaveBeenCalled();
    });

    it.each(["!lb tc", "!lb help", "!lb \"trivia\"", "!lb \"points\"", "!lb \"yap\"", "!lb \"count\"", "!lb \"Cool Name\" Alice", "!leaderboard", "!leaderboard trivia"])(
      "preserves the existing RPG/custom route for %s", async (content) => {
        const { registry, handlers } = setup();
        const result = await registry.dispatchMessage({ ...makeMessage({ guildId: "g0", content }), __dryRun: true });
        expect(result).toMatchObject({ ok: true, canonicalCmd: "!leaderboard", exposeLogicalId: null });
        for (const handler of Object.values(handlers)) expect(handler).not.toHaveBeenCalled();
      }
    );
  });

  it("dispatches !clam only as a whole word at the start of the message", async () => {
    const { registerToybox: realToybox } = await vi.importActual("../../toybox.js");
    registerToybox.mockImplementation(realToybox);
    const registry = buildCommandRegistry({});
    const send = vi.fn();
    const message = content => ({ ...makeMessage({ guildId: "g0", content }), channel: { send } });

    for (const content of ["!clam", "!CLAM now", "!clam?", "!clam, please", "!clam🐚", "!clam\nplease"]) {
      send.mockClear();
      await registry.dispatchMessage(message(content));
      expect(send).toHaveBeenCalledExactlyOnceWith("clam chowder?");
    }
    send.mockClear();
    for (const content of ["!claim", "!clams", "!clam2", "!clam_chowder", "!clamé", "hey !clam", " !clam", "!!clam", "!rig?"]) {
      await registry.dispatchMessage(message(content));
    }
    await registry.dispatchMessage({ ...message("!clam!"), __dryRun: true });
    await registry.dispatchMessage({ ...message("!clam!"), guildId: "g2" });
    expect(send).not.toHaveBeenCalled();
  });

  it("allows only opted-in registered commands to bypass the channel allowlist", () => {
    isAdminOrPrivileged.mockReturnValue(true);
    registerTrades.mockImplementation((register) => {
      register("!say", vi.fn(), "", { allowOutsideAllowedChannels: true });
      register("!regular", vi.fn(), "", { admin: true });
    });
    const reg = buildCommandRegistry({});

    for (const content of ["!say", " !SAY\t123 hello\nworld "]) {
      expect(reg.canBypassChannelAllowlist(makeBypassMessage({ content }))).toBe(true);
    }
    for (const content of ["!saymore 123 hello", "?say 123 hello", "!regular", "hello !say"]) {
      expect(reg.canBypassChannelAllowlist(makeBypassMessage({ content }))).toBe(false);
    }
  });

  it("rejects allowlist bypass for ordinary users, DMs, and bot messages", () => {
    registerTrades.mockImplementation((register) => {
      register("!say", vi.fn(), "", { allowOutsideAllowedChannels: true });
    });
    const reg = buildCommandRegistry({});
    const message = makeBypassMessage({ content: "!say 123 hello" });

    expect(reg.canBypassChannelAllowlist(message)).toBe(false);
    isAdminOrPrivileged.mockReturnValue(true);
    expect(reg.canBypassChannelAllowlist({ ...message, guild: null, guildId: null })).toBe(false);
    expect(reg.canBypassChannelAllowlist({ ...message, author: { id: "bot", bot: true } })).toBe(false);
  });

  it("respects exposure and channel policy before bypassing the global allowlist", () => {
    isAdminOrPrivileged.mockReturnValue(true);
    registerTrades.mockImplementation((register) => {
      register.expose({
        logicalId: "ping",
        name: "ping",
        handler: vi.fn(),
        opts: { allowOutsideAllowedChannels: true },
      });
    });
    const reg = buildCommandRegistry({});

    expect(reg.canBypassChannelAllowlist(makeBypassMessage({ guildId: "g1", content: "!ping" }))).toBe(false);
    expect(reg.canBypassChannelAllowlist(makeBypassMessage({ guildId: "g1", content: "?ping" }))).toBe(true);
    expect(reg.canBypassChannelAllowlist(makeBypassMessage({ guildId: "g2", content: "!ping" }))).toBe(false);
    expect(reg.canBypassChannelAllowlist(makeBypassMessage({ guildId: "g3", content: "!ping" }))).toBe(false);
    expect(reg.canBypassChannelAllowlist(makeBypassMessage({ guildId: "g3", channelId: "c-allowed", content: "!ping" }))).toBe(true);
  });

  it("shares development and April Fools prefix parsing with allowlist bypass", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-31T12:00:00Z"));
    isAdminOrPrivileged.mockReturnValue(true);
    registerTrades.mockImplementation((register) => {
      register("!say", vi.fn(), "", { allowOutsideAllowedChannels: true });
    });
    const reg = buildCommandRegistry({});
    const devMessage = makeBypassMessage({ content: "!!say 123 hello" });

    vi.stubEnv("ENV", "prod");
    expect(reg.canBypassChannelAllowlist(devMessage)).toBe(false);
    vi.stubEnv("ENV", "dev");
    expect(reg.canBypassChannelAllowlist(devMessage)).toBe(true);

    for (const prefix of ["!?", "?!", "!!!"]) {
      expect(reg.canBypassChannelAllowlist(makeBypassMessage({ content: `${prefix}say 123 hello` }))).toBe(false);
    }
    vi.setSystemTime(new Date("2026-04-01T12:00:00Z"));
    for (const prefix of ["!?", "?!", "!!!"]) {
      expect(reg.canBypassChannelAllowlist(makeBypassMessage({ content: `${prefix}say 123 hello` }))).toBe(true);
    }
  });

  it("can dispatch outside allowed channels without running passive message hooks", async () => {
    const handler = vi.fn();
    const hook = vi.fn();
    registerTrades.mockImplementation((register) => {
      register("!say", handler, "", { allowOutsideAllowedChannels: true });
      register.onMessage(hook);
    });
    const reg = buildCommandRegistry({});
    const message = makeBypassMessage({ content: "!say 123 hello\nworld" });

    await reg.dispatchMessage(message, { skipMessageHooks: true });
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ rest: "123 hello\nworld" }));
    expect(hook).not.toHaveBeenCalled();

    await reg.dispatchMessage(message);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(hook).toHaveBeenCalledWith(expect.objectContaining({ message, isCommand: true, commandName: "!say" }));
  });

  it.each(["listener", "onMessage"])("routes other bots only to opted-in %s hooks while preserving human and own-bot hooks", async (method) => {
    const regularHook = vi.fn();
    const botHook = vi.fn();
    const command = vi.fn();
    registerTools.mockImplementation((register) => {
      register.listener(regularHook);
      register[method](botHook, { allowExternalBots: true });
      register("!giveaway", command);
    });
    const reg = buildCommandRegistry({ client: { user: { id: "spec" } } });
    const message = { ...makeMessage({ content: "!giveaway" }), author: { id: "giveaway-bot", bot: true } };

    await reg.dispatchMessageHooks(message);

    expect(botHook).toHaveBeenCalledExactlyOnceWith({ message });
    expect(regularHook).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();

    for (const author of [{ id: "spec", bot: true }, { id: "human", bot: false }]) {
      const nextMessage = { ...message, author };
      await reg.dispatchMessageHooks(nextMessage);
      expect(regularHook).toHaveBeenLastCalledWith({ message: nextMessage });
      expect(botHook).toHaveBeenLastCalledWith({ message: nextMessage });
    }
    expect(regularHook).toHaveBeenCalledTimes(2);
    expect(botHook).toHaveBeenCalledTimes(3);
    expect(command).not.toHaveBeenCalled();
  });

  it("integrates Toybox say authorization, help, and multiline delivery outside allowed channels", async () => {
    const actualToybox = await vi.importActual("../../toybox.js");
    registerToybox.mockImplementation(actualToybox.registerToybox);
    isAdminOrPrivileged.mockReturnValue(true);
    const reg = buildCommandRegistry({});
    const targetId = "123456789012345678";
    const target = {
      id: targetId,
      guildId: "g0",
      isSendable: () => true,
      isThread: () => false,
      permissionsFor: () => ({ has: () => true }),
      send: vi.fn(),
    };
    const message = makeBypassMessage({ content: `!say ${targetId} hello intbkty\n  world` });
    message.guild.channels = { fetch: vi.fn(async () => target) };
    message.client = { user: { id: "bot" } };
    message.react = vi.fn();

    expect(reg.canBypassChannelAllowlist(message)).toBe(true);
    const privilegedHelp = reg.helpModel("g0", message).find((page) => page.category === "Fun");
    expect(privilegedHelp.lines).toContain("!say <channel/thread> <message> — post a message as the bot (admin/privileged)");
    expect(privilegedHelp.lines.some((line) => line.startsWith("/say "))).toBe(true);
    expect(reg.listSlash()).toContain("say");

    await reg.dispatchMessage(message, { skipMessageHooks: true });
    expect(message.guild.channels.fetch).toHaveBeenCalledWith(targetId);
    expect(target.send).toHaveBeenCalledWith("hello intbkty\n  world");
    expect(message.reply).not.toHaveBeenCalled();
    expect(message.react).not.toHaveBeenCalled();

    const interaction = {
      isChatInputCommand: () => true,
      commandName: "say",
      guildId: message.guildId,
      guild: message.guild,
      client: message.client,
      user: message.author,
      options: {
        getString: (name) => ({ channel_id: targetId, message: "hello privately\n  world" })[name] ?? null,
        getBoolean: () => null,
        getAttachment: () => null,
      },
      reply: vi.fn(),
      deferReply: vi.fn(async () => {}),
      editReply: vi.fn(async () => {}),
    };
    await reg.dispatchInteraction(interaction);
    expect(interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(target.send).toHaveBeenLastCalledWith("hello privately\n  world");
    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith({ content: `✅ Sent to <#${targetId}>.` });
    expect(interaction.reply).not.toHaveBeenCalled();

    isAdminOrPrivileged.mockReturnValue(false);
    expect(reg.canBypassChannelAllowlist(message)).toBe(false);
    const ordinaryHelp = reg.helpModel("g0", message).find((page) => page.category === "Fun");
    expect(ordinaryHelp.lines.some((line) => line.startsWith("!say "))).toBe(false);
    expect(ordinaryHelp.lines.some((line) => line.startsWith("/say "))).toBe(false);
  });

  it("integrates privileged edit routing, help, and private slash delivery", async () => {
    const actualToybox = await vi.importActual("../../toybox.js");
    registerToybox.mockImplementation(actualToybox.registerToybox);
    isAdminOrPrivileged.mockReturnValue(true);
    const reg = buildCommandRegistry({});
    const channelId = "123456789012345678";
    const messageId = "234567890123456789";
    const target = { author: { id: "bot" }, edit: vi.fn() };
    const channel = {
      id: channelId,
      guildId: "g0",
      isSendable: () => true,
      permissionsFor: () => ({ has: () => true }),
      messages: { fetch: vi.fn(async () => target) },
    };
    const message = makeBypassMessage({ content: `!edit <#${channelId}> ${messageId} updated\n  text` });
    message.guild.channels = { fetch: vi.fn(async () => channel) };
    message.client = { user: { id: "bot" } };

    vi.stubEnv("ENV", "prod");
    expect(reg.canBypassChannelAllowlist(message)).toBe(true);
    const devMessage = { ...message, content: `!${message.content}` };
    expect(reg.canBypassChannelAllowlist(devMessage)).toBe(false);
    vi.stubEnv("ENV", "dev");
    expect(reg.canBypassChannelAllowlist(devMessage)).toBe(true);
    await reg.dispatchMessage(devMessage, { skipMessageHooks: true });
    expect(channel.messages.fetch).toHaveBeenCalledWith(messageId);
    expect(target.edit).toHaveBeenCalledWith({ content: "updated\n  text" });

    const interaction = {
      isChatInputCommand: () => true,
      commandName: "edit",
      guildId: message.guildId,
      guild: message.guild,
      client: message.client,
      user: message.author,
      options: { getString: (name) => ({ channel_id: channelId, message_id: messageId, message: "slash update" })[name] },
      reply: vi.fn(),
      deferReply: vi.fn(),
      editReply: vi.fn(),
    };
    expect(reg.listSlash()).toContain("edit");
    const privilegedHelp = reg.helpModel("g0", message).find((page) => page.category === "Fun");
    expect(privilegedHelp.lines.some((line) => line.startsWith("!edit "))).toBe(true);
    expect(privilegedHelp.lines.some((line) => line.startsWith("/edit "))).toBe(true);
    await reg.dispatchInteraction(interaction);
    expect(target.edit).toHaveBeenLastCalledWith({ content: "slash update" });
    expect(interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith({ content: `✅ Edited message ${messageId} in <#${channelId}>.` });
    expect(interaction.reply).not.toHaveBeenCalled();

    isAdminOrPrivileged.mockReturnValue(false);
    expect(reg.canBypassChannelAllowlist(message)).toBe(false);
    const ordinaryHelp = reg.helpModel("g0", message).find((page) => page.category === "Fun");
    expect(ordinaryHelp.lines.some((line) => /^[!/]edit\b/.test(line))).toBe(false);
  });

  it("exposes vote in Tools help and dispatches it without an allowlist bypass", async () => {
    const actualVote = await vi.importActual("../../tools/vote.js");
    registerTools.mockImplementation(actualVote.registerVote);
    const reg = buildCommandRegistry({});
    const message = makeBypassMessage({ content: "!vote range A:C" });
    message.id = "123456789012345678";
    message.delete = vi.fn();
    const target = { guildId: message.guildId, channelId: message.channelId, react: vi.fn() };
    message.channel = { messages: { fetch: vi.fn(async () => ({ first: () => target })) } };

    const toolsHelp = reg.helpModel(message.guildId, message).find((page) => page.category === "Tools");
    expect(toolsHelp.lines.some((line) => line.startsWith("!vote "))).toBe(true);
    expect(reg.canBypassChannelAllowlist(message)).toBe(false);
    const result = await reg.dispatchMessage(message);
    expect(result).toMatchObject({ ok: true, executed: true, canonicalCmd: "!vote" });
    expect(message.channel.messages.fetch).toHaveBeenCalledWith({ limit: 1, before: message.id });
    expect(target.react.mock.calls.map(([emoji]) => emoji)).toEqual(["🇦", "🇧", "🇨"]);
    expect(message.delete).toHaveBeenCalledTimes(1);
    expect(message.delete.mock.invocationCallOrder[0]).toBeGreaterThan(target.react.mock.invocationCallOrder[2]);
    expect(message.reply).not.toHaveBeenCalled();
    isAdminOrPrivileged.mockReturnValue(true);
    expect(reg.canBypassChannelAllowlist(message)).toBe(false);
  });

  it("ignores dev prefixes in prod mode", async () => {
    const handler = vi.fn(async () => {});
    registerTrades.mockImplementation((register) => {
      register.expose({
        logicalId: "ping",
        name: "ping",
        handler,
        help: "!ping - check",
        opts: { category: "Info" },
      });
    });

    const prevEnv = process.env.ENV;
    process.env.ENV = "prod";
    const reg = buildCommandRegistry({});

    await reg.dispatchMessage(makeMessage({ guildId: "g0", content: "!!ping" }));
    await reg.dispatchMessage(makeMessage({ guildId: "g1", content: "??ping" }));
    expect(handler).not.toHaveBeenCalled();

    process.env.ENV = prevEnv;
  });

  it("routes dev prefixes in dev mode", async () => {
    const handler = vi.fn(async () => {});
    registerTrades.mockImplementation((register) => {
      register.expose({
        logicalId: "ping",
        name: "ping",
        handler,
        help: "!ping - check",
        opts: { category: "Info" },
      });
    });

    const prevEnv = process.env.ENV;
    process.env.ENV = "dev";
    const reg = buildCommandRegistry({});

    await reg.dispatchMessage(makeMessage({ guildId: "g0", content: "!!ping" }));
    await reg.dispatchMessage(makeMessage({ guildId: "g1", content: "??ping" }));
    expect(handler).toHaveBeenCalledTimes(2);

    process.env.ENV = prevEnv;
  });

  it("register.expose routes by exposure (bang/q/off)", async () => {
    const handler = vi.fn(async () => {});
    registerTrades.mockImplementation((register) => {
      register.expose({
        logicalId: "ping",
        name: "ping",
        handler,
        help: "!ping - check",
        opts: { category: "Info" },
      });
    });

    const reg = buildCommandRegistry({});

    await reg.dispatchMessage(makeMessage({ guildId: "g0", content: "!ping" }));
    expect(handler).toHaveBeenCalledTimes(1);

    await reg.dispatchMessage(makeMessage({ guildId: "g0", content: "?ping" }));
    expect(handler).toHaveBeenCalledTimes(1);

    await reg.dispatchMessage(makeMessage({ guildId: "g1", content: "?ping" }));
    expect(handler).toHaveBeenCalledTimes(2);

    await reg.dispatchMessage(makeMessage({ guildId: "g1", content: "!ping" }));
    expect(handler).toHaveBeenCalledTimes(2);

    await reg.dispatchMessage(makeMessage({ guildId: "g2", content: "!ping" }));
    await reg.dispatchMessage(makeMessage({ guildId: "g2", content: "?ping" }));
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("dispatchMessage supports dry-run preflight without executing handlers", async () => {
    const handler = vi.fn(async () => {});
    registerTrades.mockImplementation((register) => {
      register.expose({
        logicalId: "ping",
        name: "ping",
        handler,
        help: "!ping - check",
        opts: { category: "Info" },
      });
    });

    const reg = buildCommandRegistry({});
    const msg = makeMessage({ guildId: "g0", content: "!ping" });
    msg.__dryRun = true;

    const result = await reg.dispatchMessage(msg);
    expect(result).toMatchObject({
      ok: true,
      dryRun: true,
      executed: false,
      cmd: "!ping",
      canonicalCmd: "!ping",
      exposeLogicalId: "ping",
      reason: "dry_run_ok",
    });
    expect(handler).not.toHaveBeenCalled();
    expect(msg.reply).not.toHaveBeenCalled();
  });

  it("dry-run preflight reports wrong-prefix exposure mismatches", async () => {
    const handler = vi.fn(async () => {});
    registerTrades.mockImplementation((register) => {
      register.expose({
        logicalId: "ping",
        name: "ping",
        handler,
        help: "!ping - check",
        opts: { category: "Info" },
      });
    });

    const reg = buildCommandRegistry({});
    const msg = makeMessage({ guildId: "g1", content: "!ping" });
    msg.__dryRun = true;

    const result = await reg.dispatchMessage(msg);
    expect(result).toMatchObject({
      ok: false,
      reason: "wrong_prefix",
      dryRun: true,
      executed: false,
      exposeLogicalId: "ping",
      silent: true,
    });
    expect(handler).not.toHaveBeenCalled();
    expect(msg.reply).not.toHaveBeenCalled();
  });

  it("dry-run preflight reports channel blocks without replying", async () => {
    const handler = vi.fn(async () => {});
    registerTrades.mockImplementation((register) => {
      register.expose({
        logicalId: "ping",
        name: "ping",
        handler,
        help: "!ping - check",
        opts: { category: "Info" },
      });
    });

    const reg = buildCommandRegistry({});
    const msg = makeMessage({ guildId: "g3", channelId: "c-denied", content: "!ping" });
    msg.__dryRun = true;

    const result = await reg.dispatchMessage(msg);
    expect(result).toMatchObject({
      ok: false,
      reason: "channel_blocked",
      dryRun: true,
      executed: false,
      silent: false,
      notifyText: "This command isn’t allowed in this channel.",
    });
    expect(handler).not.toHaveBeenCalled();
    expect(msg.reply).not.toHaveBeenCalled();
  });

  it("register.component routes to the longest matching prefix", async () => {
    const shortHandler = vi.fn(async () => {});
    const longHandler = vi.fn(async () => {});

    registerTrades.mockImplementation((register) => {
      register.component("foo:", shortHandler);
      register.component("foo:bar:", longHandler);
    });

    const reg = buildCommandRegistry({});
    const interaction = {
      customId: "foo:bar:xyz",
      isChatInputCommand: () => false,
      isModalSubmit: () => false,
    };

    await reg.dispatchInteraction(interaction);
    expect(longHandler).toHaveBeenCalledTimes(1);
    expect(shortHandler).toHaveBeenCalledTimes(0);
  });

  it("register.component rejects duplicate prefixes", () => {
    registerTrades.mockImplementation((register) => {
      register.component("dup:", async () => {});
      register.component("dup:", async () => {});
    });

    expect(() => buildCommandRegistry({})).toThrow(/Duplicate component prefix/);
  });

  it("register.expose respects channel policies with silent=false", async () => {
    const handler = vi.fn(async () => {});
    registerTrades.mockImplementation((register) => {
      register.expose({
        logicalId: "ping",
        name: "ping",
        handler,
        help: "!ping - check",
        opts: { category: "Info" },
      });
    });

    const reg = buildCommandRegistry({});

    const msg = makeMessage({ guildId: "g3", channelId: "c-denied", content: "!ping" });
    await reg.dispatchMessage(msg);
    expect(msg.reply).toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it("registerInfo receives helpModel", () => {
    const reg = buildCommandRegistry({});
    const call = lastCall(registerInfo);
    expect(call[1]?.helpModel).toBe(reg.helpModel);
  });

  it("helpModel moves admin commands to the Admin category", () => {
    const handler = vi.fn(async () => {});
    registerTrades.mockImplementation((register) => {
      register("!usercmd", handler, "!usercmd — user", { category: "Info" });
      register("!admincmd", handler, "!admincmd — admin", { category: "Info", admin: true });
    });

    isAdminOrPrivileged.mockReturnValue(true);
    const reg = buildCommandRegistry({});

    const pages = reg.helpModel("g1", makeMessage({ guildId: "g1" }));
    const info = pages.find((page) => page.category === "Info");
    const admin = pages.find((page) => page.category === "Admin");

    expect(info?.lines || []).toContain("!usercmd — user");
    expect(info?.lines || []).not.toContain("!admincmd — admin");
    expect(admin?.lines || []).toContain("!admincmd — admin");
  });

  it("helpModel hides admin commands for non-admin viewers", () => {
    const handler = vi.fn(async () => {});
    registerTrades.mockImplementation((register) => {
      register("!admincmd", handler, "!admincmd — admin", { category: "Info", admin: true });
    });

    isAdminOrPrivileged.mockReturnValue(false);
    const reg = buildCommandRegistry({});
    const pages = reg.helpModel("g1", makeMessage({ guildId: "g1" }));

    expect(pages.some((page) => page.category === "Admin")).toBe(false);
    expect(pages.some((page) => (page.lines || []).includes("!admincmd — admin"))).toBe(false);
  });

  it("helpModel sorts categories alphabetically with Admin last", () => {
    const handler = vi.fn(async () => {});
    registerTrades.mockImplementation((register) => {
      register("!alpha", handler, "!alpha — user", { category: "Alpha" });
      register("!beta", handler, "!beta — user", { category: "Beta" });
      register("!admincmd", handler, "!admincmd — admin", { category: "Info", admin: true });
    });

    isAdminOrPrivileged.mockReturnValue(true);
    const reg = buildCommandRegistry({});
    const pages = reg.helpModel("g1", makeMessage({ guildId: "g1" }));
    const categories = pages.map((page) => page.category);

    const subset = categories.filter((cat) => ["Alpha", "Beta", "Admin"].includes(cat));
    expect(subset).toEqual(["Alpha", "Beta", "Admin"]);
    expect(categories[categories.length - 1]).toBe("Admin");
  });

  it("helpModel keeps admin commands in override categories", () => {
    const handler = vi.fn(async () => {});
    registerTrades.mockImplementation((register) => {
      register("!admincmd", handler, "!admincmd — admin", {
        category: "Info",
        admin: true,
        adminCategory: "Contests",
      });
    });

    isAdminOrPrivileged.mockReturnValue(true);
    const reg = buildCommandRegistry({});
    const pages = reg.helpModel("g1", makeMessage({ guildId: "g1" }));

    const contests = pages.find((page) => page.category === "Contests");
    const admin = pages.find((page) => page.category === "Admin");

    expect(contests?.lines || []).toContain("!admincmd — admin");
    expect(admin?.lines || []).not.toContain("!admincmd — admin");
  });

  it("dispatchMessage logs errors from handlers without throwing", async () => {
    const handler = vi.fn(async () => {
      throw new Error("boom");
    });
    registerTrades.mockImplementation((register) => {
      register.expose({
        logicalId: "boom",
        name: "boom",
        handler,
        help: "!boom - test",
        opts: { category: "Info" },
      });
    });

    const reg = buildCommandRegistry({});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await reg.dispatchMessage(makeMessage({ guildId: "g0", content: "!boom" }));

    expect(handler).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledTimes(1);

    errSpy.mockRestore();
  });

  it("dispatchMessage blocks bang commands disabled in the guild", async () => {
    const handler = vi.fn(async () => {});
    registerTrades.mockImplementation((register) => {
      register("!bangoff", handler, "!bangoff — test");
    });

    const reg = buildCommandRegistry({});
    const msg = makeMessage({ guildId: "g1", content: "!bangoff" });
    await reg.dispatchMessage(msg);

    expect(handler).not.toHaveBeenCalled();
    expect(msg.reply).toHaveBeenCalledWith("This command isn’t allowed in this server.");
  });

  it("routes April Fools bypass prefixes to the exposed command", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-01T12:00:00Z"));

    const handler = vi.fn(async () => {});
    registerTrades.mockImplementation((register) => {
      register.expose({
        logicalId: "ping",
        name: "ping",
        handler,
        help: "!ping - check",
        opts: { category: "Info" },
      });
    });

    const reg = buildCommandRegistry({});

    await reg.dispatchMessage(makeMessage({ guildId: "g0", content: "?!ping" }));
    await reg.dispatchMessage(makeMessage({ guildId: "g1", content: "!!!ping" }));

    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler.mock.calls[0][0]).toMatchObject({ cmd: "!ping", aprilFoolsBypass: true });
    expect(handler.mock.calls[1][0]).toMatchObject({ cmd: "?ping", aprilFoolsBypass: true });
  });

  it("ignores April Fools bypass prefixes outside April 1 ET", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-31T12:00:00Z"));

    const handler = vi.fn(async () => {});
    registerTrades.mockImplementation((register) => {
      register.expose({
        logicalId: "ping",
        name: "ping",
        handler,
        help: "!ping - check",
        opts: { category: "Info" },
      });
    });

    const reg = buildCommandRegistry({});
    const msg = makeMessage({ guildId: "g0", content: "!?ping" });

    const result = await reg.dispatchMessage(msg);
    expect(result).toMatchObject({ ok: false, reason: "unknown_command" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("dispatchInteraction logs errors from slash handlers without throwing", async () => {
    const handler = vi.fn(async () => {
      throw new Error("slash boom");
    });
    registerTrades.mockImplementation((register) => {
      register.slash({ name: "boom", description: "test" }, handler);
    });

    const reg = buildCommandRegistry({});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const interaction = {
      commandName: "boom",
      isChatInputCommand: () => true,
    };

    await reg.dispatchInteraction(interaction);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledTimes(1);

    errSpy.mockRestore();
  });

  it("dispatchInteraction routes autocomplete interactions", async () => {
    const autoHandler = vi.fn(async () => {});
    registerTrades.mockImplementation((register) => {
      register.slash({ name: "auto", description: "test" }, async () => {}, {
        autocomplete: autoHandler,
      });
    });

    const reg = buildCommandRegistry({});
    const interaction = {
      commandName: "auto",
      isAutocomplete: () => true,
    };

    await reg.dispatchInteraction(interaction);
    expect(autoHandler).toHaveBeenCalledTimes(1);
  });

  it("dispatchInteraction blocks slash commands disabled in the guild", async () => {
    const handler = vi.fn(async () => {});
    registerTrades.mockImplementation((register) => {
      register.slash({ name: "slashoff", description: "test" }, handler);
    });

    const reg = buildCommandRegistry({});
    const interaction = {
      commandName: "slashoff",
      guildId: "g1",
      isChatInputCommand: () => true,
      reply: vi.fn(async () => {}),
    };

    await reg.dispatchInteraction(interaction);
    expect(handler).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "This command isn’t allowed in this server.",
        flags: 64,
      })
    );
  });

  it("helpModel hides slash commands disabled in the guild", () => {
    registerTrades.mockImplementation((register) => {
      register.slash({ name: "slashoff", description: "test" }, async () => {});
      register.slash({ name: "slashion", description: "ok" }, async () => {});
    });

    const reg = buildCommandRegistry({});
    const pages = reg.helpModel("g1");
    const flat = pages.flatMap((p) => p.lines);
    expect(flat.some((line) => line.includes("/slashoff"))).toBe(false);
    expect(flat.some((line) => line.includes("/slashion"))).toBe(true);
  });

  it("falls back to component handler when rarity retry throws", async () => {
    handleRarityInteraction.mockImplementationOnce(async () => {
      throw new Error("rarity boom");
    });

    const componentHandler = vi.fn(async () => {});
    registerTrades.mockImplementation((register) => {
      register.component("rarity_retry:", componentHandler);
    });

    const reg = buildCommandRegistry({});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const interaction = {
      customId: "rarity_retry:abc",
      isChatInputCommand: () => false,
      isModalSubmit: () => false,
      guildId: "g1",
      guild: { id: "g1" },
      channel: { id: "c1" },
      user: { id: "u1" },
      member: {},
    };

    await reg.dispatchInteraction(interaction);
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(componentHandler).toHaveBeenCalledTimes(1);

    errSpy.mockRestore();
  });
});
