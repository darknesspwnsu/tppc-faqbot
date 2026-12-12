import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  isAdminOrPrivileged: vi.fn(() => true),
  sendDm: vi.fn(async () => ({ ok: true })),
  registerScheduler: vi.fn(),
  startTimeout: vi.fn(({ fn }) => {
    const t = setTimeout(fn, 0);
    t.unref = () => {};
    return t;
  }),
  clearTimer: vi.fn((timer) => {
    if (timer) clearTimeout(timer);
  }),
  getVerifiedRoleIds: vi.fn(() => ["role1"]),
  parseSecondsToMs: vi.fn((raw) => {
    const s = String(raw || "").trim().toLowerCase();
    const m = /^(\d+)\s*s$/.exec(s);
    if (!m) return { error: "Delay must be specified in seconds, e.g. `2s` (1s–30s)." };
    const seconds = Number(m[1]);
    if (seconds < 1) return { error: "Delay must be at least 1 second." };
    if (seconds > 30) return { error: "Delay cannot exceed 30 seconds." };
    return { ms: seconds * 1000, seconds };
  }),
}));

vi.mock("../../db.js", () => ({ getDb: mocks.getDb }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: mocks.isAdminOrPrivileged }));
vi.mock("../../shared/dm.js", () => ({ sendDm: mocks.sendDm }));
vi.mock("../../shared/scheduler_registry.js", () => ({ registerScheduler: mocks.registerScheduler }));
vi.mock("../../shared/timer_utils.js", () => ({
  startTimeout: mocks.startTimeout,
  clearTimer: mocks.clearTimer,
}));
vi.mock("../../contests/eligibility.js", () => ({ getVerifiedRoleIds: mocks.getVerifiedRoleIds }));
vi.mock("../../contests/rng.js", () => ({ parseSecondsToMs: mocks.parseSecondsToMs }));

import {
  registerScheduledCommands,
  registerScheduledCommandsScheduler,
  __testables,
} from "../../contests/scheduled_commands.js";
import { registerToybox } from "../../toybox.js";

const SAY_TARGET = { ok: true, canonicalCmd: "!say", exposeLogicalId: null };
const DESTINATION_ID = "123456789012345678";

function startDueSay({ failure = null, privileged = true, command = "!say #spectreon-dev  **hi**\n\n  indented" } = {}) {
  mocks.isAdminOrPrivileged.mockReturnValue(privileged);
  const execute = vi.fn(async (sql) => {
    if (sql.includes("FROM scheduled_contest_commands")) {
      return [[{
        id: 34,
        guild_id: "g1",
        channel_id: "c1",
        creator_user_id: "u1",
        command_text: command,
        execute_at_ms: Date.now() - 1_000,
      }]];
    }
    return [{ affectedRows: 1 }];
  });
  mocks.getDb.mockReturnValue({ execute });

  const source = { id: "c1", isTextBased: () => true, send: vi.fn(async () => ({})) };
  const destination = {
    id: DESTINATION_ID,
    guildId: "g1",
    name: "spectreon-dev",
    isSendable: () => true,
    isThread: () => false,
    permissionsFor: () => ({ has: () => failure !== "permission" }),
    send: vi.fn(async () => {
      if (failure === "send") throw new Error("Discord send failed");
      return {};
    }),
  };
  const guild = {
    id: "g1",
    members: { fetch: vi.fn(async () => ({ id: "member1" })) },
    channels: { fetch: vi.fn(async () => new Map([[destination.id, destination]])) },
  };
  const handlers = new Map();
  const register = (name, handler) => handlers.set(name, handler);
  register.slash = vi.fn();
  register.expose = vi.fn();
  register.listener = vi.fn();
  registerToybox(register);

  const dispatchMessage = vi.fn(async (message) => {
    if (!message.__dryRun) {
      const rest = message.content.slice(message.content.search(/\s/) + 1);
      await handlers.get("!say")({ message, rest });
    }
    return SAY_TARGET;
  });
  const client = {
    user: { id: "bot1" },
    spectreonCommandRegistry: { dispatchMessage },
    guilds: { cache: new Map([[guild.id, guild]]) },
    channels: { cache: new Map([[source.id, source]]) },
    users: { fetch: vi.fn(async () => ({ id: "u1" })) },
  };
  registerScheduledCommandsScheduler({});
  mocks.registerScheduler.mock.calls[0][1]({ client });
  return { execute, source, destination, dispatchMessage };
}

function makeRegister() {
  const calls = { slash: [], listener: [] };
  return {
    slash: (config, handler, opts) => calls.slash.push({ config, handler, opts }),
    listener: (handler) => calls.listener.push(handler),
    calls,
  };
}

function makeInteraction({
  sub = "create",
  time = "5m",
  command = "!roll 1d100",
  scheduleId = "1",
  guildId = "g1",
  channelId = "c1",
  dispatchResult = { ok: true, canonicalCmd: "!roll", exposeLogicalId: "rng.roll" },
} = {}) {
  return {
    guildId,
    channelId,
    guild: {
      id: guildId,
      members: {
        fetch: vi.fn(async () => ({ id: "member1" })),
      },
    },
    channel: {
      id: channelId,
      isTextBased: () => true,
      send: vi.fn(async () => ({})),
    },
    member: { id: "member1", permissions: { has: vi.fn(() => true) } },
    user: { id: "u1" },
    options: {
      getSubcommand: () => sub,
      getString: (key) => {
        if (key === "time") return time;
        if (key === "command") return command;
        if (key === "schedule_id") return scheduleId;
        return null;
      },
    },
    client: {
      spectreonCommandRegistry: {
        dispatchMessage: vi.fn(async () => dispatchResult),
      },
      guilds: { cache: new Map(), fetch: vi.fn() },
      channels: { cache: new Map(), fetch: vi.fn() },
      users: { fetch: vi.fn(async () => ({ id: "u1" })) },
    },
    reply: vi.fn(async () => {}),
    followUp: vi.fn(async () => {}),
  };
}

describe("contests/scheduled_commands", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __testables.resetState();
  });

  it("creates a schedule for an allowed command", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("INSERT INTO scheduled_contest_commands")) return [{ insertId: 42 }];
      return [[]];
    });
    mocks.getDb.mockReturnValue({ execute });
    mocks.isAdminOrPrivileged.mockReturnValue(true);

    const register = makeRegister();
    registerScheduledCommands(register);
    const scheduleSlash = register.calls.slash.find((c) => c.config.name === "schedule");

    const interaction = makeInteraction();
    await scheduleSlash.handler({ interaction });

    expect(interaction.client.spectreonCommandRegistry.dispatchMessage).toHaveBeenCalledTimes(1);
    expect(interaction.client.spectreonCommandRegistry.dispatchMessage.mock.calls[0][0]).toMatchObject({
      __dryRun: true,
      content: "!roll 1d100",
    });
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO scheduled_contest_commands"),
      ["g1", "c1", "u1", "!roll 1d100", expect.any(Number)]
    );
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        embeds: [expect.objectContaining({ description: expect.stringContaining("Scheduled command **#42**") })],
        flags: 64,
      })
    );
  });

  it.each([
    "!say #spectreon-dev  hi",
    `!say ${DESTINATION_ID} **hi**\n\n  indented`,
    `!say\t<#${DESTINATION_ID}> hi`,
    `!say #spectreon-dev ${"a".repeat(2000)}`,
  ])("schedules say with a 10-second delay without posting early (%#)", async (command) => {
    const execute = vi.fn(async (sql) => sql.includes("INSERT INTO scheduled_contest_commands")
      ? [{ insertId: 42 }]
      : [[]]);
    mocks.getDb.mockReturnValue({ execute });
    mocks.isAdminOrPrivileged.mockReturnValue(true);
    const register = makeRegister();
    registerScheduledCommands(register);
    const scheduleSlash = register.calls.slash.find((c) => c.config.name === "schedule");
    const interaction = makeInteraction({ time: "10s", command, dispatchResult: SAY_TARGET });

    const before = Date.now();
    await scheduleSlash.handler({ interaction });

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO scheduled_contest_commands"),
      ["g1", "c1", "u1", command, expect.any(Number)]
    );
    const inserted = execute.mock.calls.find(([sql]) => sql.includes("INSERT INTO scheduled_contest_commands"));
    expect(inserted[1][4]).toBeGreaterThanOrEqual(before + 10_000);
    expect(inserted[1][4]).toBeLessThanOrEqual(Date.now() + 10_000);
    expect(interaction.channel.send).not.toHaveBeenCalled();
    expect(interaction.client.spectreonCommandRegistry.dispatchMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ __dryRun: true, content: command })
    );
    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
      embeds: [expect.objectContaining({ description: expect.stringContaining("Scheduled command **#42**") })], flags: 64,
    }));
  });

  it.each([
    ["!say hi", "Usage:"],
    ["!say #spectreon-dev", "Usage:"],
    ["!say #spectreon-dev   ", "Usage:"],
    ["!say spectreon-dev hi", "Usage:"],
    [`!say #spectreon-dev ${"a".repeat(2001)}`, "2,000 characters"],
  ])("rejects invalid scheduled say arguments without saving (%#)", async (command, error) => {
    const execute = vi.fn(async () => [[]]);
    mocks.getDb.mockReturnValue({ execute });
    mocks.isAdminOrPrivileged.mockReturnValue(true);
    const register = makeRegister();
    registerScheduledCommands(register);
    const scheduleSlash = register.calls.slash.find((c) => c.config.name === "schedule");
    const interaction = makeInteraction({ command, dispatchResult: SAY_TARGET });

    await scheduleSlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining(error), flags: 64,
    }));
    expect(execute).not.toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO scheduled_contest_commands"), expect.anything()
    );
    expect(interaction.channel.send).not.toHaveBeenCalled();
  });

  it("executes a due say once without public confirmation", async () => {
    const ctx = startDueSay();
    await vi.waitFor(() => expect(ctx.execute).toHaveBeenCalledWith(
      expect.stringContaining("DELETE FROM scheduled_contest_commands"), ["g1", 34]
    ));

    expect(ctx.destination.send).toHaveBeenCalledExactlyOnceWith("**hi**\n\n  indented");
    expect(ctx.source.send).not.toHaveBeenCalled();
    expect(mocks.sendDm).not.toHaveBeenCalled();
    expect(ctx.dispatchMessage.mock.calls.map(([message]) => message.__dryRun)).toEqual([true, false]);
  });

  it.each([
    ["permission", "permission to view and send"],
    ["send", "couldn't send the message"],
  ])("DMs a scheduled say delivery failure without a public error (%s)", async (failure, reason) => {
    const ctx = startDueSay({ failure });
    await vi.waitFor(() => expect(ctx.execute).toHaveBeenCalledWith(
      expect.stringContaining("DELETE FROM scheduled_contest_commands"), ["g1", 34]
    ));

    expect(mocks.sendDm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      user: { id: "u1" }, feature: "schedule", payload: expect.stringContaining(reason),
    }));
    expect(ctx.source.send).not.toHaveBeenCalled();
    expect(ctx.destination.send).toHaveBeenCalledTimes(failure === "send" ? 1 : 0);
  });

  it("DMs a valid failure notice for a maximum-length scheduled say without breaking Unicode", async () => {
    const command = `!say #spectreon-dev ${"💬".repeat(1000)}`;
    const ctx = startDueSay({ failure: "send", command });
    await vi.waitFor(() => expect(ctx.execute).toHaveBeenCalledWith(
      expect.stringContaining("DELETE FROM scheduled_contest_commands"), ["g1", 34]
    ));

    expect(mocks.sendDm).toHaveBeenCalledTimes(1);
    const { payload } = mocks.sendDm.mock.calls[0][0];
    expect(payload.length).toBeLessThanOrEqual(2000);
    expect(payload.isWellFormed()).toBe(true);
    expect(payload).toContain("Scheduled command #34 failed.");
    expect(payload).toContain("I couldn't send the message.");
    expect(payload).toContain("Channel: <#c1>");
    expect(payload).toContain("Command: !say #spectreon-dev 💬");
    expect(payload.endsWith("…")).toBe(true);
    expect(ctx.source.send).not.toHaveBeenCalled();
    expect(ctx.destination.send).toHaveBeenCalledExactlyOnceWith("💬".repeat(1000));
  });

  it("does not execute scheduled say after its creator loses privileges", async () => {
    const ctx = startDueSay({ privileged: false });
    await vi.waitFor(() => expect(ctx.execute).toHaveBeenCalledWith(
      expect.stringContaining("DELETE FROM scheduled_contest_commands"), ["g1", 34]
    ));

    expect(ctx.dispatchMessage).not.toHaveBeenCalled();
    expect(ctx.destination.send).not.toHaveBeenCalled();
    expect(ctx.source.send).not.toHaveBeenCalled();
    expect(mocks.sendDm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      payload: expect.stringContaining("Creator no longer has admin/privileged permission"),
    }));
  });

  it("rejects non-admin users", async () => {
    const execute = vi.fn(async () => [[]]);
    mocks.getDb.mockReturnValue({ execute });
    mocks.isAdminOrPrivileged.mockReturnValue(false);

    const register = makeRegister();
    registerScheduledCommands(register);
    const scheduleSlash = register.calls.slash.find((c) => c.config.name === "schedule");

    const interaction = makeInteraction();
    await scheduleSlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "❌ You do not have permission to use this command.",
      })
    );
    expect(execute).not.toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO scheduled_contest_commands"),
      expect.anything()
    );
  });

  it("rejects commands outside the hard allowlist", async () => {
    const execute = vi.fn(async () => [[]]);
    mocks.getDb.mockReturnValue({ execute });
    mocks.isAdminOrPrivileged.mockReturnValue(true);

    const register = makeRegister();
    registerScheduledCommands(register);
    const scheduleSlash = register.calls.slash.find((c) => c.config.name === "schedule");

    const interaction = makeInteraction({
      command: "!customlb list",
      dispatchResult: { ok: true, canonicalCmd: "!customlb", exposeLogicalId: null },
    });
    await scheduleSlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "❌ That command is not allowed by `/schedule`.",
        flags: 64,
      })
    );
    expect(execute).not.toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO scheduled_contest_commands"),
      expect.anything()
    );
  });

  it("enforces strict RNG argument validation at schedule time", async () => {
    const execute = vi.fn(async () => [[]]);
    mocks.getDb.mockReturnValue({ execute });
    mocks.isAdminOrPrivileged.mockReturnValue(true);

    const register = makeRegister();
    registerScheduledCommands(register);
    const scheduleSlash = register.calls.slash.find((c) => c.config.name === "schedule");

    const interaction = makeInteraction({
      command: "!roll bad",
      dispatchResult: { ok: true, canonicalCmd: "!roll", exposeLogicalId: "rng.roll" },
    });
    await scheduleSlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Invalid roll format"),
        flags: 64,
      })
    );
    expect(execute).not.toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO scheduled_contest_commands"),
      expect.anything()
    );
  });

  it("lists pending schedules", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("FROM scheduled_contest_commands")) {
        return [[
          {
            id: 7,
            guild_id: "g1",
            channel_id: "c1",
            creator_user_id: "u2",
            command_text: "!roll 1d100",
            execute_at_ms: Date.now() + 60_000,
            created_at: "2026-01-01T00:00:00Z",
          },
        ]];
      }
      return [[]];
    });
    mocks.getDb.mockReturnValue({ execute });
    mocks.isAdminOrPrivileged.mockReturnValue(true);

    const register = makeRegister();
    registerScheduledCommands(register);
    const scheduleSlash = register.calls.slash.find((c) => c.config.name === "schedule");

    const interaction = makeInteraction({ sub: "list" });
    await scheduleSlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        embeds: [expect.objectContaining({
          title: "🗓️ Scheduled commands",
          description: expect.stringContaining("**#7**"),
        })],
        flags: 64,
      })
    );
  });

  it("paginates every scheduled command privately without truncating commands or dropping IDs", async () => {
    const command = `!say #general ${"planned message ".repeat(22)}end-marker`;
    const rows = Array.from({ length: 31 }, (_, index) => ({
      id: index + 1, guild_id: "g1", channel_id: "c1", creator_user_id: "u2",
      command_text: command, execute_at_ms: 1767268800000 + index * 60_000,
    }));
    const execute = vi.fn(async (sql) => sql.includes("WHERE guild_id = ?") ? [rows] : [[]]);
    mocks.getDb.mockReturnValue({ execute });
    mocks.isAdminOrPrivileged.mockReturnValue(true);
    const register = makeRegister();
    registerScheduledCommands(register);
    const interaction = makeInteraction({ sub: "list" });

    await register.calls.slash.find((c) => c.config.name === "schedule").handler({ interaction });

    const pages = [...interaction.reply.mock.calls, ...interaction.followUp.mock.calls].map(([page]) => page);
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      expect(page.flags).toBe(64);
      expect(page.allowedMentions).toEqual({ parse: [], repliedUser: false });
      expect(page.embeds[0].description.length).toBeLessThanOrEqual(4096);
      expect(page.embeds[0].footer.text).toContain("Page ");
    }
    const body = pages.map((page) => page.embeds[0].description).join("\n");
    expect(body.match(/end-marker/g)).toHaveLength(31);
    for (let id = 1; id <= rows.length; id++) expect(body).toContain(`**#${id}**`);
    expect(body).toContain("<t:1767268800:f> (<t:1767268800:R>)");
    expect(body).toContain("<#c1> · Created by <@u2>");
  });

  it("shows an actionable private empty schedule card", async () => {
    mocks.getDb.mockReturnValue({ execute: vi.fn(async () => [[]]) });
    mocks.isAdminOrPrivileged.mockReturnValue(true);
    const register = makeRegister();
    registerScheduledCommands(register);
    const interaction = makeInteraction({ sub: "list" });

    await register.calls.slash.find((c) => c.config.name === "schedule").handler({ interaction });

    const [payload] = interaction.reply.mock.calls[0];
    expect(payload.flags).toBe(64);
    expect(payload.embeds[0].description).toContain("No scheduled commands");
    expect(payload.embeds[0].description).toContain("`/schedule create`");
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it("cancels an existing schedule by id", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("WHERE guild_id = ? AND id = ?") && sql.includes("LIMIT 1")) {
        return [[
          {
            id: 9,
            guild_id: "g1",
            channel_id: "c1",
            creator_user_id: "u1",
            command_text: "!roll 1d100",
            execute_at_ms: Date.now() + 60_000,
            created_at: "2026-01-01T00:00:00Z",
          },
        ]];
      }
      if (sql.includes("DELETE FROM scheduled_contest_commands")) return [{ affectedRows: 1 }];
      return [[]];
    });
    mocks.getDb.mockReturnValue({ execute });
    mocks.isAdminOrPrivileged.mockReturnValue(true);

    const register = makeRegister();
    registerScheduledCommands(register);
    const scheduleSlash = register.calls.slash.find((c) => c.config.name === "schedule");

    const interaction = makeInteraction({ sub: "cancel", scheduleId: "9" });
    await scheduleSlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "✅ Cancelled scheduled command #9.",
        flags: 64,
      })
    );
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("DELETE FROM scheduled_contest_commands"),
      ["g1", 9]
    );
  });

  it("runtime re-check failures DM the job creator", async () => {
    const now = Date.now() - 1_000;
    const execute = vi.fn(async (sql) => {
      if (sql.includes("FROM scheduled_contest_commands")) {
        return [[
          {
            id: 33,
            guild_id: "g1",
            channel_id: "c1",
            creator_user_id: "u1",
            command_text: "!roll 1d100",
            execute_at_ms: now,
            created_at: "2026-01-01T00:00:00Z",
          },
        ]];
      }
      if (sql.includes("DELETE FROM scheduled_contest_commands")) return [{ affectedRows: 1 }];
      return [[]];
    });
    mocks.getDb.mockReturnValue({ execute });
    mocks.isAdminOrPrivileged.mockReturnValue(false);

    const guild = {
      id: "g1",
      members: { fetch: vi.fn(async () => ({ id: "member1" })) },
    };
    const channel = {
      id: "c1",
      isTextBased: () => true,
      send: vi.fn(async () => ({})),
    };
    const client = {
      spectreonCommandRegistry: {
        dispatchMessage: vi.fn(async () => ({ ok: true, canonicalCmd: "!roll", exposeLogicalId: "rng.roll" })),
      },
      guilds: { cache: { get: vi.fn(() => guild) }, fetch: vi.fn(async () => guild) },
      channels: { cache: { get: vi.fn(() => channel) }, fetch: vi.fn(async () => channel) },
      users: { fetch: vi.fn(async () => ({ id: "u1" })) },
    };

    registerScheduledCommandsScheduler({});
    expect(mocks.registerScheduler).toHaveBeenCalledTimes(1);
    const start = mocks.registerScheduler.mock.calls[0][1];
    start({ client });

    await new Promise((resolve) => setTimeout(resolve, 10));
    await Promise.resolve();

    expect(mocks.sendDm).toHaveBeenCalledTimes(1);
    expect(mocks.sendDm.mock.calls[0][0]).toMatchObject({
      feature: "schedule",
    });
  });

  it("shows help text for /schedule help", async () => {
    const execute = vi.fn(async () => [[]]);
    mocks.getDb.mockReturnValue({ execute });
    mocks.isAdminOrPrivileged.mockReturnValue(true);

    const register = makeRegister();
    registerScheduledCommands(register);
    const scheduleSlash = register.calls.slash.find((c) => c.config.name === "schedule");

    const interaction = makeInteraction({ sub: "help" });
    await scheduleSlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        embeds: [expect.objectContaining({ title: "🗓️ Schedule help" })],
        flags: 64,
      })
    );
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        embeds: [expect.objectContaining({ description: expect.stringContaining("`!/?roll`, `!/?choose`, `!/?elim`, `!/?awesome`") })],
      })
    );
    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
      embeds: [expect.objectContaining({ description: expect.stringContaining("`!say <channel/thread> <message>`") })],
    }));
  });
});
