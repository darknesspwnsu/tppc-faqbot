import { describe, it, expect, vi, afterEach } from "vitest";

const originalEnv = { ...process.env };
const expectedProfileDescription = "type /help or !help to see what I can do\n\nProfile picture artwork by Darkness\n\nhttps://tenor.com/view/ralph-wiggum-simpsons-hi-bye-gif-16529059407582436389";
const profileFileUrl = new URL("../../configs/bot_profile.txt", import.meta.url);

async function loadBotModule({
  allowedChannels = "",
  slashGuildId = "",
  applicationDescription = "old description",
  profileText,
} = {}) {
  vi.resetModules();

  process.env = {
    ...originalEnv,
    DISCORD_TOKEN: "token",
    ALLOWED_CHANNEL_IDS: allowedChannels,
    SLASH_GUILD_ID: slashGuildId,
  };

  const dispatchMessage = vi.fn(async () => {});
  const canBypassChannelAllowlist = vi.fn(() => false);
  const dispatchMessageHooks = vi.fn(async () => {});
  const dispatchInteraction = vi.fn(async () => {});
  const syncSlashCommands = vi.fn(async () => {});
  const listBang = vi.fn(() => ["!a"]);
  const listSlash = vi.fn(() => ["a"]);

  const buildCommandRegistry = vi.fn(() => ({
    dispatchMessage,
    canBypassChannelAllowlist,
    dispatchMessageHooks,
    dispatchInteraction,
    listBang,
    listSlash,
    syncSlashCommands,
  }));

  const initDb = vi.fn(async () => {});
  const startSchedulers = vi.fn();
  const startAvatarRotation = vi.fn();
  const actualFs = await vi.importActual("node:fs/promises");
  const readProfileFile = vi.fn(async (...args) => profileText ?? actualFs.readFile(...args));

  vi.doMock("node:fs/promises", () => ({
    ...actualFs,
    readFile: (file, ...args) => String(file) === profileFileUrl.href
      ? readProfileFile(file, ...args)
      : actualFs.readFile(file, ...args),
  }));

  let clients = [];

  vi.doMock("discord.js", () => {
    class Client {
      constructor() {
        this.user = { id: "user1", tag: "bot#0001" };
        this.application = {
          id: "app1",
          description: applicationDescription,
          fetch: vi.fn(async () => this.application),
          edit: vi.fn(async () => this.application),
        };
        this._events = { once: new Map(), on: new Map() };
        clients.push(this);
      }
      once(event, cb) {
        this._events.once.set(event, cb);
      }
      on(event, cb) {
        this._events.on.set(event, cb);
      }
      login = vi.fn(async () => {});
    }

    return {
      Client,
      GatewayIntentBits: {},
      Partials: {},
      Events: { ClientReady: "ready", InteractionCreate: "interactionCreate" },
      __clients: clients,
    };
  });

  vi.doMock("../../commands.js", () => ({ buildCommandRegistry }));
  vi.doMock("../../db.js", () => ({
    initDb,
    getDb: () => ({ execute: vi.fn(async () => [[]]) }),
  }));
  vi.doMock("../../avatar_rotation.js", () => ({
    startAvatarRotation,
    stopAvatarRotation: vi.fn(),
  }));
  vi.doMock("../../schedulers.js", () => ({ startSchedulers }));

  await import("../../bot.js");
  const { __clients } = await import("discord.js");
  return {
    buildCommandRegistry,
    dispatchMessage,
    canBypassChannelAllowlist,
    dispatchMessageHooks,
    dispatchInteraction,
    syncSlashCommands,
    listBang,
    listSlash,
    initDb,
    startSchedulers,
    startAvatarRotation,
    readProfileFile,
    client: __clients[0],
  };
}

afterEach(() => {
  process.env = { ...originalEnv };
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("bot.js", () => {
  it("wires registry and syncs slash commands on ready", async () => {
    const { client, buildCommandRegistry, syncSlashCommands } = await loadBotModule({
      slashGuildId: "g1",
    });

    expect(buildCommandRegistry).toHaveBeenCalledWith({ client });

    const ready = client._events.once.get("ready");
    expect(ready).toBeTypeOf("function");

    await ready();
    expect(syncSlashCommands).toHaveBeenCalledWith({
      token: "token",
      appId: "app1",
      guildId: "g1",
    });
  });

  it("syncs the exact profile description after starting schedulers and avatar rotation", async () => {
    const { client, startSchedulers, startAvatarRotation, readProfileFile } = await loadBotModule();

    expect(readProfileFile).not.toHaveBeenCalled();

    await client._events.once.get("ready")();

    expect(readProfileFile).toHaveBeenCalledExactlyOnceWith(profileFileUrl, "utf8");
    expect(client.application.fetch).toHaveBeenCalledExactlyOnceWith();
    expect(client.application.edit).toHaveBeenCalledExactlyOnceWith({ description: expectedProfileDescription });
    expect(startSchedulers).toHaveBeenCalledExactlyOnceWith({ client });
    expect(startAvatarRotation).toHaveBeenCalledExactlyOnceWith({ client });
    expect(startSchedulers.mock.invocationCallOrder[0]).toBeLessThan(readProfileFile.mock.invocationCallOrder[0]);
    expect(startAvatarRotation.mock.invocationCallOrder[0]).toBeLessThan(readProfileFile.mock.invocationCallOrder[0]);
    expect(readProfileFile.mock.invocationCallOrder[0]).toBeLessThan(client.application.fetch.mock.invocationCallOrder[0]);
  });

  it.each([
    ["updated content", "Updated profile text"],
    ["400 characters", "a".repeat(400)],
  ])("loads current trimmed profile text from the file at ready (%s)", async (_kind, description) => {
    const { client, readProfileFile } = await loadBotModule();
    readProfileFile.mockResolvedValueOnce(` \n${description}\n `);

    await client._events.once.get("ready")();

    expect(client.application.edit).toHaveBeenCalledExactlyOnceWith({ description });
  });

  it.each([
    ["missing", null],
    ["empty", " \n\t "],
    ["too long", "a".repeat(401)],
  ])("keeps startup running without touching Discord when the profile file is %s", async (kind, profileText) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client, startSchedulers, startAvatarRotation, readProfileFile } = await loadBotModule({ profileText });
    if (kind === "missing") readProfileFile.mockRejectedValueOnce(new Error("ENOENT: missing profile file"));

    await expect(client._events.once.get("ready")()).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith("Bot profile description sync failed:", expect.any(String));
    expect(client.application.fetch).not.toHaveBeenCalled();
    expect(client.application.edit).not.toHaveBeenCalled();
    expect(startSchedulers).toHaveBeenCalledExactlyOnceWith({ client });
    expect(startAvatarRotation).toHaveBeenCalledExactlyOnceWith({ client });
    expect(startSchedulers.mock.invocationCallOrder[0]).toBeLessThan(readProfileFile.mock.invocationCallOrder[0]);
    expect(startAvatarRotation.mock.invocationCallOrder[0]).toBeLessThan(readProfileFile.mock.invocationCallOrder[0]);
  });

  it("leaves the profile unchanged when its description already matches", async () => {
    const { client } = await loadBotModule({ applicationDescription: expectedProfileDescription });

    await client._events.once.get("ready")();

    expect(client.application.fetch).toHaveBeenCalledExactlyOnceWith();
    expect(client.application.edit).not.toHaveBeenCalled();
  });

  it.each(["fetch", "edit"])("keeps startup running when profile %s fails", async (operation) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client, startSchedulers, startAvatarRotation } = await loadBotModule();
    client.application[operation].mockRejectedValueOnce(new Error("Discord unavailable"));

    await expect(client._events.once.get("ready")()).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith("Bot profile description sync failed:", "Discord unavailable");
    expect(startSchedulers).toHaveBeenCalledExactlyOnceWith({ client });
    expect(startAvatarRotation).toHaveBeenCalledExactlyOnceWith({ client });
    expect(startSchedulers.mock.invocationCallOrder[0]).toBeLessThan(client.application.fetch.mock.invocationCallOrder[0]);
    expect(startAvatarRotation.mock.invocationCallOrder[0]).toBeLessThan(client.application.fetch.mock.invocationCallOrder[0]);
    if (operation === "fetch") expect(client.application.edit).not.toHaveBeenCalled();
  });

  it("dispatches messages only when they pass guards", async () => {
    const { client, dispatchMessage, dispatchMessageHooks } = await loadBotModule({
      allowedChannels: "c1,c2",
    });

    const handler = client._events.on.get("messageCreate");
    expect(handler).toBeTypeOf("function");

    await handler({ guild: null });
    await handler({ guild: {}, author: { bot: true } });
    await handler({ guild: {}, author: { bot: false }, channelId: "c3" });
    expect(dispatchMessage).not.toHaveBeenCalled();
    expect(dispatchMessageHooks).not.toHaveBeenCalled();

    await handler({ guild: {}, author: { bot: false }, channelId: "c2" });
    expect(dispatchMessage).toHaveBeenCalledTimes(1);
  });

  it("dispatches message hooks for the bot's own messages", async () => {
    const { client, dispatchMessage, dispatchMessageHooks } = await loadBotModule({
      allowedChannels: "c1",
    });

    const handler = client._events.on.get("messageCreate");
    expect(handler).toBeTypeOf("function");

    await handler({ guild: {}, author: { bot: true, id: "user1" }, channelId: "c1" });
    expect(dispatchMessageHooks).toHaveBeenCalledTimes(1);
    expect(dispatchMessage).not.toHaveBeenCalled();
  });

  it.each(["c1", ""])("passes other bots to passive hooks without running commands (allowlist: %s)", async (allowedChannels) => {
    const { client, dispatchMessage, dispatchMessageHooks, canBypassChannelAllowlist } = await loadBotModule({
      allowedChannels,
    });
    const message = {
      guild: { id: "g1" }, guildId: "g1", channelId: "c1",
      author: { id: "giveaway-bot", bot: true }, content: "!say 123 giveaway starting",
    };

    await client._events.on.get("messageCreate")(message);

    expect(dispatchMessageHooks).toHaveBeenCalledExactlyOnceWith(message);
    expect(dispatchMessage).not.toHaveBeenCalled();
    expect(canBypassChannelAllowlist).not.toHaveBeenCalled();
  });

  it("dispatches approved commands outside allowed channels without passive hooks", async () => {
    const { client, dispatchMessage, dispatchMessageHooks, canBypassChannelAllowlist } = await loadBotModule({
      allowedChannels: "c1",
    });
    canBypassChannelAllowlist.mockReturnValue(true);
    const handler = client._events.on.get("messageCreate");
    const message = { guild: {}, author: { id: "u1", bot: false }, channelId: "c2", content: "!say 123 hello" };

    await handler(message);
    expect(canBypassChannelAllowlist).toHaveBeenCalledWith(message);
    expect(dispatchMessage).toHaveBeenCalledWith(message, { skipMessageHooks: true });
    expect(dispatchMessageHooks).not.toHaveBeenCalled();
  });

  it("keeps DMs and bots blocked even if a command could bypass channel restrictions", async () => {
    const { client, dispatchMessage, dispatchMessageHooks, canBypassChannelAllowlist } = await loadBotModule({
      allowedChannels: "c1",
    });
    canBypassChannelAllowlist.mockReturnValue(true);
    const handler = client._events.on.get("messageCreate");

    await handler({ guild: null, author: { bot: false }, channelId: "dm", content: "!say 123 hello" });
    await handler({ guild: {}, author: { id: "other-bot", bot: true }, channelId: "c2", content: "!say 123 hello" });
    await handler({ guild: {}, author: { id: "user1", bot: true }, channelId: "c2", content: "!say 123 hello" });
    expect(canBypassChannelAllowlist).not.toHaveBeenCalled();
    expect(dispatchMessage).not.toHaveBeenCalled();
    expect(dispatchMessageHooks).not.toHaveBeenCalled();
  });

  it("dispatches interactions through the registry", async () => {
    const { client, dispatchInteraction } = await loadBotModule();

    const handler = client._events.on.get("interactionCreate");
    expect(handler).toBeTypeOf("function");

    await handler({ id: "i1" });
    expect(dispatchInteraction).toHaveBeenCalledTimes(1);
  });
});
