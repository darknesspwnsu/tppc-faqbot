import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({
  getDb: vi.fn(),
}));

vi.mock("../../db.js", () => dbMocks);
vi.mock("../../shared/metrics.js", () => ({ metrics: { increment: vi.fn(), incrementExternalFetch: vi.fn(), incrementSchedulerRun: vi.fn() } }));
vi.mock("tsx/esm/api", () => ({
  tsImport: vi.fn(async () => ({
    default: { g1: { users: ["privileged-user"], roles: ["privileged-role"] } },
  })),
}));

import { registerReminders, __testables } from "../../tools/reminders.js";

function makeRegister() {
  const calls = { slash: [], listener: [], listenerOptions: [] };
  return {
    slash: (config, handler, opts) => calls.slash.push({ config, handler, opts }),
    listener: (handler, opts) => {
      calls.listener.push(handler);
      calls.listenerOptions.push(opts);
    },
    calls,
  };
}

function makeInteraction({
  guildId = "g1",
  channelId = "c1",
  sub,
  phrase,
  users,
  ignoreUsers,
  fromUserId = null,
  fromUserIsBot = false,
  messageId,
  time,
  at,
  repeat,
  userId = "u1",
  isAdmin = false,
} = {}) {
  const permissions = isAdmin ? { has: vi.fn(() => true) } : { has: vi.fn(() => false) };
  return {
    guildId,
    channelId,
    member: { permissions },
    user: {
      id: userId,
      send: vi.fn(async () => {}),
    },
    options: {
      getSubcommand: () => sub,
      getString: (key) => {
        if (key === "phrase") return phrase;
        if (key === "users") return users;
        if (key === "ignore_users") return ignoreUsers;
        if (key === "message_id") return messageId;
        if (key === "time") return time;
        if (key === "at") return at;
        if (key === "repeat") return repeat;
        if (key === "notify_id") return phrase;
        if (key === "reminder_id") return phrase;
        return null;
      },
      getUser: (key) => {
        if (key !== "from_user") return null;
        if (!fromUserId) return null;
        return { id: fromUserId, bot: fromUserIsBot };
      },
      getFocused: () => phrase || "",
    },
    reply: vi.fn(async () => {}),
    followUp: vi.fn(async () => {}),
    respond: vi.fn(async () => {}),
    client: {
      users: { fetch: vi.fn(async () => ({ send: vi.fn(async () => {}) })) },
      guilds: { cache: { has: vi.fn(() => true) } },
    },
  };
}

function makeNotifyMember({ userId = "u1", guildId = "g1", isAdmin = false, roles = [] } = {}) {
  return {
    id: userId,
    user: { id: userId },
    guild: { id: guildId },
    permissions: { has: vi.fn(() => isAdmin) },
    roles: { cache: new Map(roles.map(id => [id, {}])) },
  };
}

function makeNotifyBotMessage({ authorId = "b1", content = "giveaway starts now", member = makeNotifyMember() } = {}) {
  const send = vi.fn(async () => {});
  const fetchMember = vi.fn(async () => member);
  const message = {
    guildId: "g1", guild: { id: "g1", members: { fetch: fetchMember } },
    channelId: "c1", id: "bot-message", content,
    author: { id: authorId, bot: true },
    client: { user: { id: "spec" }, users: { fetch: vi.fn(async () => ({ send })) } },
  };
  return { message, send, fetchMember };
}

function expectReminderSetReply(reply, unix, assumeTz = false) {
  const payload = reply.mock.calls[0]?.[0];
  expect(payload?.content).toContain("✅ Reminder set for <t:");
  if (unix) {
    const suffix = assumeTz
      ? " (No timezone specified in input, assuming TPPC time (EST).)"
      : "";
    expect(payload?.content).toBe(`✅ Reminder set for <t:${unix}:f>.${suffix}`);
    return;
  }
  if (assumeTz) {
    expect(payload?.content).toContain("No timezone specified in input, assuming TPPC time (EST).");
  }
}

describe("tools/reminders", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __testables.resetState();
  });

  afterEach(() => {
    __testables.resetState();
    vi.useRealTimers();
  });

  it("sets a notifyme phrase", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me")) return [[]];
      if (sql.includes("INSERT INTO notify_me")) return [{ insertId: 10 }];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const notifySlash = register.calls.slash.find((c) => c.config.name === "notifyme");

    const interaction = makeInteraction({ sub: "set", phrase: "hello" });
    await notifySlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: "✅ I’ll notify you when I see: \"hello\"" })
    );
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO notify_me"),
      ["g1", "u1", "hello", null, null]
    );
  });

  it("sets notifyme with from_user and no phrase", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me")) return [[]];
      if (sql.includes("INSERT INTO notify_me")) return [{ insertId: 14 }];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const notifySlash = register.calls.slash.find((c) => c.config.name === "notifyme");

    const interaction = makeInteraction({
      sub: "set",
      phrase: "",
      fromUserId: "44444",
    });
    await notifySlash.handler({ interaction });

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO notify_me"),
      ["g1", "u1", "", "44444", null]
    );
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("✅ I’ll notify you when I see: any message (from <@44444>)"),
      })
    );
  });

  it("rejects a new explicit bot watch for an ordinary member before testing DMs or saving", async () => {
    const execute = vi.fn(async () => [[]]);
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerReminders(register);
    const notifySlash = register.calls.slash.find(c => c.config.name === "notifyme");
    const interaction = makeInteraction({ sub: "set", fromUserId: "44444", fromUserIsBot: true });

    await notifySlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: "Bot message notifications are available only to admins and configured privileged members.",
    }));
    expect(interaction.user.send).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO notify_me"), expect.anything());
  });

  it.each([
    ["admin", { isAdmin: true }],
    ["configured privileged user", { userId: "privileged-user" }],
  ])("allows an %s to create an explicit bot watch", async (_label, recipient) => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("INSERT INTO notify_me")) return [{ insertId: 44 }];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerReminders(register);
    const notifySlash = register.calls.slash.find(c => c.config.name === "notifyme");
    const interaction = makeInteraction({ sub: "set", fromUserId: "44444", fromUserIsBot: true, ...recipient });

    await notifySlash.handler({ interaction });

    expect(execute).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO notify_me"), expect.anything());
    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("I’ll notify you"),
    }));
  });

  it("rejects notifyme set without phrase and without from_user", async () => {
    const execute = vi.fn(async () => [[]]);
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const notifySlash = register.calls.slash.find((c) => c.config.name === "notifyme");

    const interaction = makeInteraction({ sub: "set", phrase: "" });
    await notifySlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("set `from_user`") })
    );
    expect(execute).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO notify_me"), expect.anything());
  });

  it("sets a notifyme phrase with ignored users", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me")) return [[]];
      if (sql.includes("INSERT INTO notify_me")) return [{ insertId: 13 }];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const notifySlash = register.calls.slash.find((c) => c.config.name === "notifyme");

    const interaction = makeInteraction({
      sub: "set",
      phrase: "contest",
      ignoreUsers: "<@11111> <@22222>",
    });
    await notifySlash.handler({ interaction });

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO notify_me"),
      ["g1", "u1", "contest", null, "[\"11111\",\"22222\"]"]
    );
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("ignoring <@11111>, <@22222>") })
    );
  });

  it("adds ignored users for an existing notifyme phrase", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me")) {
        return [[
          { id: 21, user_id: "u1", phrase: "contest", ignore_user_ids: "[\"11111\"]" },
        ]];
      }
      if (sql.includes("UPDATE notify_me SET ignore_user_ids")) return [[]];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const notifySlash = register.calls.slash.find((c) => c.config.name === "notifyme");

    const interaction = makeInteraction({
      sub: "ignore",
      phrase: "contest",
      users: "<@11111> <@33333>",
    });
    await notifySlash.handler({ interaction });

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("UPDATE notify_me SET ignore_user_ids"),
      ["[\"11111\",\"33333\"]", 21, "u1"]
    );
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("Updated ignore list") })
    );
  });

  it("adds ignored users using notifyme phrase index", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, phrase, target_user_id, ignore_user_ids, created_at FROM notify_me")) {
        return [[{ id: 41, phrase: "contest", ignore_user_ids: null }]];
      }
      if (sql.includes("SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me")) {
        return [[{ id: 41, user_id: "u1", phrase: "contest", ignore_user_ids: null }]];
      }
      if (sql.includes("UPDATE notify_me SET ignore_user_ids")) return [[]];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const notifySlash = register.calls.slash.find((c) => c.config.name === "notifyme");

    const interaction = makeInteraction({
      sub: "ignore",
      phrase: "1",
      users: "<@11111>",
    });
    await notifySlash.handler({ interaction });

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("UPDATE notify_me SET ignore_user_ids"),
      ["[\"11111\"]", 41, "u1"]
    );
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Updated ignore list for "contest"') })
    );
  });

  it("rejects notifyme when DMs are closed", async () => {
    const execute = vi.fn(async () => [[]]);
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const notifySlash = register.calls.slash.find((c) => c.config.name === "notifyme");

    const interaction = makeInteraction({ sub: "set", phrase: "hello" });
    interaction.user.send.mockRejectedValue({ code: 50007 });
    await notifySlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("couldn’t DM you") })
    );
    expect(execute).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO notify_me"), expect.anything());
  });

  it("lists notifyme phrases", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, phrase, target_user_id, ignore_user_ids, created_at FROM notify_me")) {
        return [[{ id: 1, phrase: "alpha", created_at: "2025-01-01T00:00:00Z" }]];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const notifySlash = register.calls.slash.find((c) => c.config.name === "notifyme");

    const interaction = makeInteraction({ sub: "list" });
    await notifySlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        embeds: [expect.objectContaining({ description: expect.stringContaining("**1.** alpha") })],
        flags: 64,
      })
    );
  });

  it("paginates private notification lists with stable unset numbers and complete user filters", async () => {
    const rows = Array.from({ length: 35 }, (_, index) => ({
      id: index + 500, phrase: `watch ${index + 1} ${"alpha ".repeat(45)}`,
      target_user_id: "100000000000000001", ignore_user_ids: '["100000000000000002"]',
    }));
    const execute = vi.fn(async (sql) => sql.includes("SELECT id, phrase, target_user_id") ? [rows] : [[]]);
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerReminders(register);
    const interaction = makeInteraction({ sub: "list" });

    await register.calls.slash.find((c) => c.config.name === "notifyme").handler({ interaction });

    const pages = [...interaction.reply.mock.calls, ...interaction.followUp.mock.calls].map(([page]) => page);
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      expect(page.flags).toBe(64);
      expect(page.allowedMentions).toEqual({ parse: [], repliedUser: false });
      expect(page.embeds[0].description.length).toBeLessThanOrEqual(4096);
    }
    const body = pages.map((page) => page.embeds[0].description).join("\n");
    for (let index = 1; index <= rows.length; index++) expect(body).toContain(`**${index}.** watch ${index}`);
    expect(body.match(/From <@100000000000000001>/g)).toHaveLength(35);
    expect(body.match(/Ignore <@100000000000000002>/g)).toHaveLength(35);
    expect(execute).toHaveBeenCalledWith(expect.stringContaining("WHERE guild_id = ? AND user_id = ?"), ["g1", "u1"]);
  });

  it.each(["notifyme", "remindme"])("shows an actionable private empty %s list", async (command) => {
    dbMocks.getDb.mockReturnValue({ execute: vi.fn(async () => [[]]) });
    const register = makeRegister();
    registerReminders(register);
    const interaction = makeInteraction({ sub: "list" });

    await register.calls.slash.find((c) => c.config.name === command).handler({ interaction });

    const [payload] = interaction.reply.mock.calls[0];
    expect(payload.flags).toBe(64);
    expect(payload.embeds[0].description).toContain(`/${command} set`);
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it("rejects notifyme duplicates", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me")) {
        return [[{ id: 5, user_id: "u1", phrase: "Hello" }]];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const notifySlash = register.calls.slash.find((c) => c.config.name === "notifyme");

    const interaction = makeInteraction({ sub: "set", phrase: "hello" });
    await notifySlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("already watching") })
    );
    expect(execute).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO notify_me"), expect.anything());
  });

  it("enforces notifyme limit", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me")) {
        return [[
          { id: 1, user_id: "u1", phrase: "a" },
          { id: 2, user_id: "u1", phrase: "b" },
          { id: 3, user_id: "u1", phrase: "c" },
          { id: 4, user_id: "u1", phrase: "d" },
          { id: 5, user_id: "u1", phrase: "e" },
        ]];
      }
      if (sql.includes("SELECT COUNT(*) AS total FROM notify_me")) return [[{ total: 10 }]];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const notifySlash = register.calls.slash.find((c) => c.config.name === "notifyme");

    const interaction = makeInteraction({ sub: "set", phrase: "hello" });
    await notifySlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("only have 10 notifications") })
    );
    expect(execute).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO notify_me"), expect.anything());
  });

  it("allows notifyme over limit for admins", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me")) {
        return [[
          { id: 1, user_id: "u1", phrase: "a" },
          { id: 2, user_id: "u1", phrase: "b" },
          { id: 3, user_id: "u1", phrase: "c" },
          { id: 4, user_id: "u1", phrase: "d" },
          { id: 5, user_id: "u1", phrase: "e" },
        ]];
      }
      if (sql.includes("SELECT COUNT(*) AS total FROM notify_me")) return [[{ total: 10 }]];
      if (sql.includes("INSERT INTO notify_me")) return [{ insertId: 11 }];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const notifySlash = register.calls.slash.find((c) => c.config.name === "notifyme");

    const interaction = makeInteraction({ sub: "set", phrase: "hello", isAdmin: true });
    await notifySlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("I’ll notify you") })
    );
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO notify_me"),
      ["g1", "u1", "hello", null, null]
    );
  });

  it("responds with notifyme autocomplete options", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, phrase, target_user_id, ignore_user_ids, created_at FROM notify_me")) {
        return [[{ id: 2, user_id: "u1", phrase: "beta" }]];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const notifySlash = register.calls.slash.find((c) => c.config.name === "notifyme");

    const interaction = makeInteraction({ sub: "unset", phrase: "b" });
    await notifySlash.opts.autocomplete({ interaction });

    expect(interaction.respond).toHaveBeenCalledWith([{ name: "1. beta", value: "1" }]);
  });

  it("responds with notifyme ignore autocomplete options", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, phrase, target_user_id, ignore_user_ids, created_at FROM notify_me")) {
        return [[{ id: 2, user_id: "u1", phrase: "beta" }]];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const notifySlash = register.calls.slash.find((c) => c.config.name === "notifyme");

    const interaction = makeInteraction({ sub: "ignore", phrase: "b" });
    await notifySlash.opts.autocomplete({ interaction });

    expect(interaction.respond).toHaveBeenCalledWith([{ name: "1. beta", value: "1" }]);
  });

  it("removes a notifyme entry by list index", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, phrase, target_user_id, ignore_user_ids, created_at FROM notify_me")) {
        return [[{ id: 12, phrase: "alpha", created_at: "2025-01-01T00:00:00Z" }]];
      }
      if (sql.includes("DELETE FROM notify_me")) return [[]];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const notifySlash = register.calls.slash.find((c) => c.config.name === "notifyme");

    const interaction = makeInteraction({ sub: "unset", phrase: "1" });
    await notifySlash.handler({ interaction });

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("DELETE FROM notify_me"),
      [12, "u1"]
    );
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: "✅ Notification #1 removed." })
    );
  });

  it("notifies on matching phrases", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me")) {
        return [[{ id: 3, user_id: "u1", phrase: "magic" }]];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const listener = register.calls.listener[0];

    const send = vi.fn(async () => {});
    const message = {
      guildId: "g1",
      guild: { id: "g1", members: { fetch: vi.fn() } },
      channelId: "c1",
      id: "m1",
      content: "hello magic there",
      author: { id: "u2", bot: false },
      client: { users: { fetch: vi.fn(async () => ({ send })) } },
    };

    await listener({ message });
    const payload = send.mock.calls[0][0];
    expect(payload).toContain("> hello magic there");
    expect(payload).toContain("/notifyme unset");
    expect(message.guild.members.fetch).not.toHaveBeenCalled();
  });

  it("truncates long notifyme snippets with ellipses", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me")) {
        return [[{ id: 5, user_id: "u1", phrase: "magic" }]];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const listener = register.calls.listener[0];

    const send = vi.fn(async () => {});
    const message = {
      guildId: "g1",
      channelId: "c1",
      id: "m3",
      content: `magic ${"a".repeat(260)}`,
      author: { id: "u2", bot: false },
      client: { users: { fetch: vi.fn(async () => ({ send })) } },
    };

    await listener({ message });

    const payload = send.mock.calls[0][0];
    expect(payload).toContain("...");
    expect(payload).not.toContain("a".repeat(210));
  });

  it("coalesces multiple notifyme phrases into one DM", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me")) {
        return [[
          { id: 5, user_id: "u1", phrase: "magic" },
          { id: 6, user_id: "u1", phrase: "hello" },
        ]];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const listener = register.calls.listener[0];

    const send = vi.fn(async () => {});
    const message = {
      guildId: "g1",
      channelId: "c1",
      id: "m9",
      content: "hello magic there",
      author: { id: "u2", bot: false },
      client: { users: { fetch: vi.fn(async () => ({ send })) } },
    };

    await listener({ message });

    expect(send).toHaveBeenCalledTimes(1);
    const payload = send.mock.calls[0][0];
    expect(payload).toContain("2 phrases mentioned");
    expect(payload).toContain('• "magic"');
    expect(payload).toContain('• "hello"');
  });

  it.each([
    ["admin", "u1", { isAdmin: true }],
    ["configured privileged user", "privileged-user", {}],
  ])("allows an %s recipient's saved targeted bot watch", async (_label, userId, access) => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me")) {
        return [[{ id: 4, user_id: userId, phrase: "rocket", target_user_id: "b1" }]];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    expect(register.calls.listenerOptions[0]).toEqual({ allowExternalBots: true });
    const listener = register.calls.listener[0];

    const { message, send, fetchMember } = makeNotifyBotMessage({
      content: "team rocket takeover", member: makeNotifyMember({ userId, ...access }),
    });

    await listener({ message });
    expect(fetchMember).toHaveBeenCalledExactlyOnceWith({ user: userId, force: true });
    expect(send).toHaveBeenCalledOnce();
  });

  it("matches any message when notifyme uses from_user without phrase", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me")) {
        return [[{ id: 40, user_id: "u1", phrase: "", target_user_id: "b1" }]];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const listener = register.calls.listener[0];

    const { message, send } = makeNotifyBotMessage({ content: "", member: makeNotifyMember({ isAdmin: true }) });
    message.embeds = [{ title: "Giveaway", description: "Enter to win!" }];

    await listener({ message });
    expect(send).toHaveBeenCalled();
    const payload = send.mock.calls[0][0];
    expect(payload).toContain("NotifyMe**: Message by <@b1>");
  });

  it.each([
    ["admin", "u1", { isAdmin: true }],
    ["configured privileged user", "privileged-user", {}],
    ["configured privileged role", "role-user", { roles: ["privileged-role"] }],
  ])("automatically includes future bot posts in an %s's existing phrase watch", async (_label, userId, access) => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me")) {
        return [[{ id: 50, user_id: userId, phrase: "giveaway" }]];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerReminders(register);
    const { message, send, fetchMember } = makeNotifyBotMessage({ member: makeNotifyMember({ userId, ...access }) });

    await register.calls.listener[0]({ message });

    expect(fetchMember).toHaveBeenCalledExactlyOnceWith({ user: userId, force: true });
    expect(message.client.users.fetch).toHaveBeenCalledExactlyOnceWith(userId);
    expect(send).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO notify_me"), expect.anything());
    expect(execute).not.toHaveBeenCalledWith(expect.stringContaining("UPDATE notify_me"), expect.anything());
  });

  it.each([
    ["external bot", "b1", false],
    ["external bot with from_user", "b1", true],
    ["Spec", "spec", false],
    ["Spec with from_user", "spec", true],
  ])("does not send ordinary members bot notifications for %s", async (_label, authorId, targeted) => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me")) {
        return [[{ id: 51, user_id: "u1", phrase: "giveaway", target_user_id: targeted ? authorId : null }]];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerReminders(register);
    const { message, send, fetchMember } = makeNotifyBotMessage({ authorId });
    // The originating bot's member permissions must never authorize the recipient.
    message.member = makeNotifyMember({ userId: authorId, isAdmin: true });
    message.memberPermissions = { has: () => true };

    await register.calls.listener[0]({ message });

    expect(fetchMember).toHaveBeenCalledExactlyOnceWith({ user: "u1", force: true });
    expect(message.client.users.fetch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ["admin permission", { isAdmin: true }],
    ["configured privileged role", { roles: ["privileged-role"] }],
  ])("stops bot notifications immediately after a recipient loses their %s", async (_label, access) => {
    const execute = vi.fn(async (sql) => sql.includes("SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me")
      ? [[{ id: 52, user_id: "u1", phrase: "giveaway" }]] : [[]]);
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerReminders(register);
    const { message, send, fetchMember } = makeNotifyBotMessage();
    fetchMember.mockResolvedValueOnce(makeNotifyMember(access));

    await register.calls.listener[0]({ message });
    await register.calls.listener[0]({ message: { ...message, id: "next-bot-message" } });

    expect(fetchMember).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledOnce();
  });

  it.each(["missing guild", "missing fetch", "departed", "fetch failure", "missing member", "wrong member", "wrong guild"])(
    "denies bot notifications when recipient membership cannot be verified: %s", async (failure) => {
      const execute = vi.fn(async (sql) => sql.includes("SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me")
        ? [[{ id: 53, user_id: "privileged-user", phrase: "giveaway" }]] : [[]]);
      dbMocks.getDb.mockReturnValue({ execute });
      const register = makeRegister();
      registerReminders(register);
      const { message, send, fetchMember } = makeNotifyBotMessage({ member: makeNotifyMember({ userId: "privileged-user" }) });
      if (failure === "missing guild") delete message.guild;
      if (failure === "missing fetch") message.guild.members = {};
      if (failure === "departed") fetchMember.mockRejectedValueOnce(Object.assign(new Error("Unknown Member"), { code: 10007 }));
      if (failure === "fetch failure") fetchMember.mockRejectedValueOnce(new Error("Discord unavailable"));
      if (failure === "missing member") fetchMember.mockResolvedValueOnce(null);
      if (failure === "wrong member") fetchMember.mockResolvedValueOnce(makeNotifyMember({ userId: "someone-else", isAdmin: true }));
      if (failure === "wrong guild") fetchMember.mockResolvedValueOnce(makeNotifyMember({ userId: "privileged-user", guildId: "elsewhere", isAdmin: true }));

      await register.calls.listener[0]({ message });

      expect(message.client.users.fetch).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    }
  );

  it("checks each matching recipient once and coalesces multiple bot phrase matches", async () => {
    const execute = vi.fn(async (sql) => sql.includes("SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me")
      ? [[
        { id: 54, user_id: "u1", phrase: "giveaway" },
        { id: 55, user_id: "u1", phrase: "starts" },
        { id: 56, user_id: "ordinary-user", phrase: "giveaway" },
      ]] : [[]]);
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerReminders(register);
    const { message, send, fetchMember } = makeNotifyBotMessage();
    fetchMember.mockImplementation(async ({ user }) => makeNotifyMember({ userId: user, isAdmin: user === "u1" }));

    await register.calls.listener[0]({ message });

    expect(fetchMember).toHaveBeenCalledTimes(2);
    expect(fetchMember).toHaveBeenNthCalledWith(1, { user: "u1", force: true });
    expect(fetchMember).toHaveBeenNthCalledWith(2, { user: "ordinary-user", force: true });
    expect(message.client.users.fetch).toHaveBeenCalledExactlyOnceWith("u1");
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).toContain("2 phrases mentioned");
  });

  it.each([
    ["a different target", { target_user_id: "another-bot" }],
    ["an ignored author", { ignore_user_ids: '["20000"]' }],
  ])("retains bot watch filtering for %s before recipient lookup", async (_label, filter) => {
    const execute = vi.fn(async (sql) => sql.includes("SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me")
      ? [[{ id: 57, user_id: "u1", phrase: "giveaway", ...filter }]] : [[]]);
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerReminders(register);
    const { message, send, fetchMember } = makeNotifyBotMessage({ authorId: "20000", member: makeNotifyMember({ isAdmin: true }) });

    await register.calls.listener[0]({ message });

    expect(fetchMember).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("does not notify when author is in phrase ignore list", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me")) {
        return [[
          { id: 31, user_id: "u1", phrase: "contest", ignore_user_ids: "[\"20000\"]" },
        ]];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const listener = register.calls.listener[0];

    const send = vi.fn(async () => {});
    const message = {
      guildId: "g1",
      channelId: "c1",
      id: "m10",
      content: "contest now",
      author: { id: "20000", bot: false },
      client: { users: { fetch: vi.fn(async () => ({ send })) } },
    };

    await listener({ message });
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects remindme set with invalid input", async () => {
    const execute = vi.fn(async () => [[]]);
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const remindSlash = register.calls.slash.find((c) => c.config.name === "remindme");

    const interaction = makeInteraction({ sub: "set", phrase: "hi", messageId: "123", time: "10m" });
    await remindSlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("exactly one") })
    );
  });

  it("rejects remindme when DMs are closed", async () => {
    const execute = vi.fn(async () => [[]]);
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const remindSlash = register.calls.slash.find((c) => c.config.name === "remindme");

    const interaction = makeInteraction({ sub: "set", phrase: "hi", time: "10m" });
    interaction.user.send.mockRejectedValue({ code: 50007 });
    await remindSlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("couldn’t DM you") })
    );
    expect(execute).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO reminders"), expect.anything());
  });

  it("rejects remindme with invalid message id", async () => {
    const execute = vi.fn(async () => [[]]);
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const remindSlash = register.calls.slash.find((c) => c.config.name === "remindme");

    const interaction = makeInteraction({ sub: "set", messageId: "abc", time: "10m" });
    await remindSlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("valid numeric message ID") })
    );
  });

  it("rejects remindme when time and at are both provided", async () => {
    const execute = vi.fn(async () => [[]]);
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const remindSlash = register.calls.slash.find((c) => c.config.name === "remindme");

    const interaction = makeInteraction({
      sub: "set",
      phrase: "ping",
      time: "10m",
      at: "2026-01-02 03:04 UTC",
    });
    await remindSlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("exactly one of `time` or `at`") })
    );
  });

  it("rejects remindme over 1 year", async () => {
    const execute = vi.fn(async () => [[]]);
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const remindSlash = register.calls.slash.find((c) => c.config.name === "remindme");

    const interaction = makeInteraction({ sub: "set", phrase: "ping", time: "2y" });
    await remindSlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("cannot exceed 1 year") })
    );
  });

  it("sets a remindme phrase and schedules it", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, phrase, message_id, channel_id")) return [[]];
      if (sql.includes("INSERT INTO reminders")) return [{ insertId: 5 }];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const remindSlash = register.calls.slash.find((c) => c.config.name === "remindme");

    const interaction = makeInteraction({ sub: "set", phrase: "ping", time: "10m" });
    await remindSlash.handler({ interaction });

    expectReminderSetReply(interaction.reply);
    expect(execute).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO reminders"), expect.anything());
  });

  it("accepts fractional durations", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));

    let insertParams = null;
    const execute = vi.fn(async (sql, params) => {
      if (sql.includes("SELECT id, phrase, message_id, channel_id")) return [[]];
      if (sql.includes("INSERT INTO reminders")) {
        insertParams = params;
        return [{ insertId: 6 }];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const remindSlash = register.calls.slash.find((c) => c.config.name === "remindme");

    const interaction = makeInteraction({ sub: "set", phrase: "ping", time: "1.5h" });
    await remindSlash.handler({ interaction });

    const expectedMs = Date.UTC(2026, 0, 1, 1, 30);
    expect(insertParams?.[5]).toBe(expectedMs);
    expectReminderSetReply(interaction.reply, Math.floor(expectedMs / 1000));

    vi.useRealTimers();
  });

  it.each(["nope", "0", "30s", "2y"])("rejects invalid repeat interval %s without saving", async (repeat) => {
    const execute = vi.fn(async () => [[]]);
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerReminders(register);
    const interaction = makeInteraction({ sub: "set", phrase: "advent", time: "10m", repeat });
    await register.calls.slash.find((c) => c.config.name === "remindme").handler({ interaction });
    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("repeat interval from 1 minute to 1 year"),
    }));
    expect(interaction.user.send).not.toHaveBeenCalled();
    expect(execute.mock.calls.some(([sql]) => sql.includes("INSERT INTO reminders"))).toBe(false);
  });

  it("persists recurring reminders and advances their original cadence after each delivery", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const execute = vi.fn(async (sql) => {
      if (sql.includes("INSERT INTO reminders")) return [{ insertId: 20 }];
      if (sql.includes("UPDATE reminders")) return [{ affectedRows: 1 }];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerReminders(register);
    const interaction = makeInteraction({ sub: "set", phrase: "advent", time: "1s", repeat: "1m" });
    const send = vi.fn(async () => {});
    interaction.client.users.fetch.mockResolvedValue({ send });
    await register.calls.slash.find((c) => c.config.name === "remindme").handler({ interaction });
    const first = Date.now() + 1000;
    expect(execute).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO reminders"),
      ["u1", "g1", "c1", null, "advent", first, 60000, null, null]);
    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("Repeats every 1 minute until removed"),
    }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(expect.stringContaining("UPDATE reminders"), [first + 60000, 20, "u1"]);
    await vi.advanceTimersByTimeAsync(60000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledWith(expect.stringContaining("UPDATE reminders"), [first + 120000, 20, "u1"]);
    expect(execute.mock.calls.some(([sql]) => sql.includes("DELETE FROM reminders"))).toBe(false);
  });

  it.each([
    ["1d", "2026-03-07T12:00:00Z", "2026-03-08T11:00:00Z", "America/New_York"],
    ["daily", "2026-10-31T11:00:00Z", "2026-11-01T12:00:00Z", "America/New_York"],
    ["1w", "2026-03-01T12:00:00Z", "2026-03-08T11:00:00Z", "America/New_York"],
    ["24h", "2026-03-07T12:00:00Z", "2026-03-08T12:00:00Z", null],
  ])("keeps %s on the requested calendar or elapsed-time schedule", async (repeat, first, next, zone) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(new Date(first).getTime() - 1000));
    const execute = vi.fn(async (sql) => {
      if (sql.includes("INSERT INTO reminders")) return [{ insertId: 21 }];
      if (sql.includes("UPDATE reminders")) return [{ affectedRows: 1 }];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerReminders(register);
    const interaction = makeInteraction({ sub: "set", phrase: "advent", time: "1s", repeat });
    await register.calls.slash.find((c) => c.config.name === "remindme").handler({ interaction });
    expect(execute.mock.calls.find(([sql]) => sql.includes("INSERT INTO reminders"))[1][7]).toBe(zone);
    await vi.advanceTimersByTimeAsync(1000);
    expect(execute).toHaveBeenCalledWith(expect.stringContaining("UPDATE reminders"), [new Date(next).getTime(), 21, "u1"]);
  });

  it("uses an explicit fixed-offset timezone for daily alarms", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-07T11:00:00Z"));
    const execute = vi.fn(async (sql) => {
      if (sql.includes("INSERT INTO reminders")) return [{ insertId: 22 }];
      if (sql.includes("UPDATE reminders")) return [{ affectedRows: 1 }];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerReminders(register);
    const interaction = makeInteraction({ sub: "set", phrase: "advent", at: "7am -05:00", repeat: "1d" });
    await register.calls.slash.find((c) => c.config.name === "remindme").handler({ interaction });
    expect(execute.mock.calls.find(([sql]) => sql.includes("INSERT INTO reminders"))[1])
      .toEqual(["u1", "g1", "c1", null, "advent", Date.parse("2026-03-07T12:00:00Z"), 86400000, "-05:00", Date.parse("2026-03-07T12:00:00Z")]);
    await vi.advanceTimersByTimeAsync(3600000);
    expect(execute).toHaveBeenCalledWith(expect.stringContaining("UPDATE reminders"), [Date.parse("2026-03-08T12:00:00Z"), 22, "u1"]);
  });

  it("loads overdue recurring reminders after restart, delivers once, and skips missed occurrences", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-05T12:00:00Z"));
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, user_id, guild_id")) return [[{
        id: 23, user_id: "u1", phrase: "advent", remind_at_ms: Date.parse("2026-01-01T12:00:00Z"),
        repeat_interval_ms: 86400000, repeat_timezone: "America/New_York",
      }]];
      if (sql.includes("UPDATE reminders")) return [{ affectedRows: 1 }];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerReminders(register);
    const interaction = makeInteraction({ sub: "list" });
    const send = vi.fn(async () => {});
    interaction.client.users.fetch.mockResolvedValue({ send });
    await register.calls.slash.find((c) => c.config.name === "remindme").handler({ interaction });
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(expect.stringContaining("UPDATE reminders"), [Date.parse("2026-01-06T12:00:00Z"), 23, "u1"]);
    await vi.advanceTimersByTimeAsync(86400000);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("restores the requested local time after a daylight-saving gap and restart", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-08T07:30:00Z"));
    // 02:30 was shifted to 03:30 for the spring gap; retain the original 02:30 anchor.
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, user_id, guild_id")) return [[{
        id: 25, user_id: "u1", phrase: "advent", remind_at_ms: Date.now(),
        repeat_interval_ms: 86400000, repeat_timezone: "America/New_York",
        repeat_anchor_ms: Date.parse("2026-03-07T07:30:00Z"),
      }]];
      if (sql.includes("UPDATE reminders")) return [{ affectedRows: 1 }];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerReminders(register);
    await register.calls.slash.find((c) => c.config.name === "remindme").handler({ interaction: makeInteraction({ sub: "list" }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(execute).toHaveBeenCalledWith(expect.stringContaining("UPDATE reminders"), [Date.parse("2026-03-09T06:30:00Z"), 25, "u1"]);
  });

  it("clears pending timers for the requesting user while retaining other users' reminders", async () => {
    vi.useFakeTimers();
    const execute = vi.fn(async () => [[]]);
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerReminders(register);
    const interaction = makeInteraction({ sub: "clear" });
    const send = vi.fn(async () => {});
    interaction.client.users.fetch.mockResolvedValue({ send });
    await register.calls.slash.find((c) => c.config.name === "remindme").handler({ interaction: makeInteraction({ sub: "list" }) });
    __testables.scheduleReminder({ id: 26, userId: "u1", phrase: "advent", remindAtMs: Date.now() + 1000, repeatIntervalMs: 60000 });
    __testables.scheduleReminder({ id: 27, userId: "u2", phrase: "trade", remindAtMs: Date.now() + 1000 });
    await register.calls.slash.find((c) => c.config.name === "remindme").handler({ interaction });
    await vi.advanceTimersByTimeAsync(61000);
    expect(interaction.client.users.fetch).toHaveBeenCalledExactlyOnceWith("u2");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(["unset", "clear"])("cancels a recurring reminder with %s during delivery without rearming", async (sub) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, phrase, message_id")) return [[{ id: 24, phrase: "advent", remind_at_ms: Date.now() }]];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerReminders(register);
    const interaction = makeInteraction({ sub, phrase: "1" });
    let finishSend;
    const send = vi.fn(() => new Promise((resolve) => { finishSend = resolve; }));
    await register.calls.slash.find((c) => c.config.name === "remindme").handler({ interaction: makeInteraction({ sub: "list" }) });
    __testables.setBootClient(interaction.client);
    interaction.client.users.fetch.mockResolvedValue({ send });
    __testables.scheduleReminder({ id: 24, userId: "u1", phrase: "advent", remindAtMs: Date.now() + 1000, repeatIntervalMs: 60000 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(send).toHaveBeenCalledTimes(1);
    await register.calls.slash.find((c) => c.config.name === "remindme").handler({ interaction });
    finishSend();
    await vi.advanceTimersByTimeAsync(120000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls.some(([sql]) => sql.includes("UPDATE reminders"))).toBe(false);
  });

  it("does not rearm a recurring reminder deleted while its next time is being saved", async () => {
    vi.useFakeTimers();
    let finishUpdate;
    const execute = vi.fn(async (sql) => {
      if (sql.includes("UPDATE reminders")) return new Promise((resolve) => { finishUpdate = resolve; });
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerReminders(register);
    const interaction = makeInteraction({ sub: "clear" });
    const send = vi.fn(async () => {});
    interaction.client.users.fetch.mockResolvedValue({ send });
    await register.calls.slash.find((c) => c.config.name === "remindme").handler({ interaction: makeInteraction({ sub: "list" }) });
    __testables.setBootClient(interaction.client);
    __testables.scheduleReminder({ id: 28, userId: "u1", phrase: "advent", remindAtMs: Date.now() + 1000, repeatIntervalMs: 60000 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(finishUpdate).toBeTypeOf("function");
    await register.calls.slash.find((c) => c.config.name === "remindme").handler({ interaction });
    finishUpdate([{ affectedRows: 1 }]);
    await vi.advanceTimersByTimeAsync(120000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("shows recurrence and next delivery in the reminder list", async () => {
    const [page] = __testables.renderRemindList([{
      phrase: "advent", remindAtMs: 1767268800000, repeatIntervalMs: 86400000, repeatTimezone: "America/New_York",
    }]);
    expect(page.embeds[0].description).toContain("**1.** advent\n<t:1767268800:f> (<t:1767268800:R>)\nRepeats every 1 day (America/New\\_York)");
  });

  it("sets a remindme using an absolute datetime (default timezone)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));

    let insertParams = null;
    const execute = vi.fn(async (sql, params) => {
      if (sql.includes("SELECT id, phrase, message_id, channel_id")) return [[]];
      if (sql.includes("INSERT INTO reminders")) {
        insertParams = params;
        return [{ insertId: 8 }];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const remindSlash = register.calls.slash.find((c) => c.config.name === "remindme");

    const interaction = makeInteraction({ sub: "set", phrase: "ping", at: "2026-01-02 03:04" });
    await remindSlash.handler({ interaction });

    expectReminderSetReply(interaction.reply, Math.floor(Date.UTC(2026, 0, 2, 8, 4) / 1000), true);
    expect(insertParams?.[5]).toBe(Date.UTC(2026, 0, 2, 8, 4));

    vi.useRealTimers();
  });

  it("sets a remindme using an absolute datetime with timezone override", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));

    let insertParams = null;
    const execute = vi.fn(async (sql, params) => {
      if (sql.includes("SELECT id, phrase, message_id, channel_id")) return [[]];
      if (sql.includes("INSERT INTO reminders")) {
        insertParams = params;
        return [{ insertId: 9 }];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const remindSlash = register.calls.slash.find((c) => c.config.name === "remindme");

    const interaction = makeInteraction({
      sub: "set",
      phrase: "ping",
      at: "2026-01-02 03:04 UTC",
    });
    await remindSlash.handler({ interaction });

    expectReminderSetReply(interaction.reply, Math.floor(Date.UTC(2026, 0, 2, 3, 4) / 1000));
    expect(insertParams?.[5]).toBe(Date.UTC(2026, 0, 2, 3, 4));

    vi.useRealTimers();
  });

  it("accepts time-only with tomorrow keywords", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T15:00:00Z"));

    let insertParams = null;
    const execute = vi.fn(async (sql, params) => {
      if (sql.includes("SELECT id, phrase, message_id, channel_id")) return [[]];
      if (sql.includes("INSERT INTO reminders")) {
        insertParams = params;
        return [{ insertId: 10 }];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const remindSlash = register.calls.slash.find((c) => c.config.name === "remindme");

    const interaction = makeInteraction({ sub: "set", phrase: "ping", at: "7am tomorow" });
    await remindSlash.handler({ interaction });

    const expectedMs = Date.UTC(2026, 0, 2, 12, 0);
    expect(insertParams?.[5]).toBe(expectedMs);
    expectReminderSetReply(interaction.reply, Math.floor(expectedMs / 1000), true);

    vi.useRealTimers();
  });

  it("rolls forward time-only without a date keyword", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T23:30:00Z"));

    let insertParams = null;
    const execute = vi.fn(async (sql, params) => {
      if (sql.includes("SELECT id, phrase, message_id, channel_id")) return [[]];
      if (sql.includes("INSERT INTO reminders")) {
        insertParams = params;
        return [{ insertId: 11 }];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const remindSlash = register.calls.slash.find((c) => c.config.name === "remindme");

    const interaction = makeInteraction({ sub: "set", phrase: "ping", at: "7am" });
    await remindSlash.handler({ interaction });

    const expectedMs = Date.UTC(2026, 0, 2, 12, 0);
    expect(insertParams?.[5]).toBe(expectedMs);
    expectReminderSetReply(interaction.reply, Math.floor(expectedMs / 1000), true);

    vi.useRealTimers();
  });

  it("rejects time-only today when it has already passed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T15:00:00Z"));

    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, phrase, message_id, channel_id")) return [[]];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const remindSlash = register.calls.slash.find((c) => c.config.name === "remindme");

    const interaction = makeInteraction({ sub: "set", phrase: "ping", at: "7am today" });
    await remindSlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("future date/time") })
    );

    vi.useRealTimers();
  });

  it("allows remindme in DMs with a phrase", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, phrase, message_id, channel_id")) return [[]];
      if (sql.includes("INSERT INTO reminders")) return [{ insertId: 6 }];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const remindSlash = register.calls.slash.find((c) => c.config.name === "remindme");

    const interaction = makeInteraction({
      sub: "set",
      phrase: "ping",
      time: "10m",
      guildId: null,
      channelId: "dm1",
    });
    await remindSlash.handler({ interaction });

    expectReminderSetReply(interaction.reply);
    expect(execute).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO reminders"), expect.anything());
  });

  it("allows remindme over limit for admins", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, phrase, message_id, channel_id")) {
        return [[
          { id: 1, phrase: "a", message_id: "", channel_id: "c1", guild_id: "g1", remind_at_ms: 1 },
          { id: 2, phrase: "b", message_id: "", channel_id: "c1", guild_id: "g1", remind_at_ms: 2 },
          { id: 3, phrase: "c", message_id: "", channel_id: "c1", guild_id: "g1", remind_at_ms: 3 },
          { id: 4, phrase: "d", message_id: "", channel_id: "c1", guild_id: "g1", remind_at_ms: 4 },
          { id: 5, phrase: "e", message_id: "", channel_id: "c1", guild_id: "g1", remind_at_ms: 5 },
        ]];
      }
      if (sql.includes("INSERT INTO reminders")) return [{ insertId: 12 }];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const remindSlash = register.calls.slash.find((c) => c.config.name === "remindme");

    const interaction = makeInteraction({ sub: "set", phrase: "ping", time: "10m", isAdmin: true });
    await remindSlash.handler({ interaction });

    expectReminderSetReply(interaction.reply);
    expect(execute).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO reminders"), expect.anything());
  });

  it("lists reminders", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, phrase, message_id, channel_id")) {
        return [[
          {
            id: 7,
            phrase: "check box",
            message_id: "",
            channel_id: "c1",
            guild_id: "g1",
            remind_at_ms: 1730000000000,
          },
        ]];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const remindSlash = register.calls.slash.find((c) => c.config.name === "remindme");

    const interaction = makeInteraction({ sub: "list" });
    await remindSlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        embeds: [expect.objectContaining({ description: expect.stringContaining("**1.** check box") })],
        flags: 64,
      })
    );
  });

  it("paginates reminders across servers with stable indexes, due times, recurrence and source links", async () => {
    const rows = Array.from({ length: 31 }, (_, index) => ({
      id: index + 500, phrase: `task ${index + 1} ${"check ".repeat(45)}`,
      message_id: `${index + 1000}`, channel_id: `channel${index}`, guild_id: `guild${index}`,
      remind_at_ms: 1767268800000 + index * 60000,
      repeat_interval_ms: 86400000, repeat_timezone: "America/New_York",
    }));
    const execute = vi.fn(async (sql) => sql.includes("SELECT id, phrase, message_id") ? [rows] : [[]]);
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerReminders(register);
    const interaction = makeInteraction({ sub: "list" });

    await register.calls.slash.find((c) => c.config.name === "remindme").handler({ interaction });

    const pages = [...interaction.reply.mock.calls, ...interaction.followUp.mock.calls].map(([page]) => page);
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      expect(page.flags).toBe(64);
      expect(page.allowedMentions).toEqual({ parse: [], repliedUser: false });
      expect(page.embeds[0].description.length).toBeLessThanOrEqual(4096);
    }
    const body = pages.map((page) => page.embeds[0].description).join("\n");
    for (let index = 1; index <= rows.length; index++) expect(body).toContain(`**${index}.** task ${index}`);
    expect(body).toContain("<t:1767268800:f> (<t:1767268800:R>)");
    expect(body.split("Repeats every 1 day (America/New\\_York)").length - 1).toBe(31);
    expect(body).toContain("https://discord.com/channels/guild30/channel30/1030");
    expect(execute).toHaveBeenCalledWith(expect.stringContaining("WHERE user_id = ?"), ["u1"]);
  });

  it("removes a reminder on unset", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT id, phrase, message_id, channel_id")) {
        return [[{ id: 7, phrase: "ping", remind_at_ms: Date.now() + 10000 }]];
      }
      if (sql.includes("DELETE FROM reminders")) return [[]];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const remindSlash = register.calls.slash.find((c) => c.config.name === "remindme");

    const interaction = makeInteraction({ sub: "unset", phrase: "1" });
    await remindSlash.handler({ interaction });

    expect(execute).toHaveBeenCalledWith(expect.stringContaining("DELETE FROM reminders"), [7, "u1"]);
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: "✅ Reminder #1 removed." })
    );
  });

  it("clears notifyme entries for the server", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("DELETE FROM notify_me WHERE guild_id")) return [[]];
      if (sql.includes("SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me")) {
        return [[{ id: 2, user_id: "u1", phrase: "beta" }]];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const notifySlash = register.calls.slash.find((c) => c.config.name === "notifyme");

    const interaction = makeInteraction({ sub: "clear" });
    await notifySlash.handler({ interaction });

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("DELETE FROM notify_me WHERE guild_id"),
      ["g1", "u1"]
    );
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("Cleared all notifications") })
    );
  });

  it("clears all reminders", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("DELETE FROM reminders WHERE user_id")) return [[]];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const remindSlash = register.calls.slash.find((c) => c.config.name === "remindme");

    const interaction = makeInteraction({ sub: "clear" });
    await remindSlash.handler({ interaction });

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("DELETE FROM reminders WHERE user_id"),
      ["u1"]
    );
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("Cleared all reminders") })
    );
  });

  it("fires a reminder and deletes it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2025-01-01T00:00:00Z"));

    const execute = vi.fn(async (sql) => {
      if (sql.includes("DELETE FROM reminders")) return [[]];
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const send = vi.fn(async () => {});
    __testables.setBootClient({ users: { fetch: vi.fn(async () => ({ send })) } });

    const now = Date.now();
    const createdAtMs = now - 5 * 60 * 1000;
    __testables.scheduleReminder({
      id: 9,
      userId: "u9",
      guildId: "g1",
      channelId: "c1",
      messageId: "m1",
      phrase: "",
      remindAtMs: now + 1000,
      createdAtMs,
    });

    await vi.advanceTimersByTimeAsync(1000);
    const setAtUnix = Math.floor(createdAtMs / 1000);
    expect(send).toHaveBeenCalledWith(expect.stringContaining(`set <t:${setAtUnix}:f>`));
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("DELETE FROM reminders"),
      [9, "u9"]
    );

    vi.useRealTimers();
  });

  it("rejects message_id reminders in DMs", async () => {
    const execute = vi.fn(async () => [[]]);
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const remindSlash = register.calls.slash.find((c) => c.config.name === "remindme");

    const interaction = makeInteraction({
      sub: "set",
      messageId: "123",
      time: "10m",
      guildId: null,
      channelId: "dm1",
    });
    await remindSlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("only work when set inside a server") })
    );
    expect(execute).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO reminders"), expect.anything());
  });

  it("rejects message_id reminders when bot is not in guild", async () => {
    const execute = vi.fn(async () => [[]]);
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerReminders(register);
    const remindSlash = register.calls.slash.find((c) => c.config.name === "remindme");

    const interaction = makeInteraction({ sub: "set", messageId: "123", time: "10m" });
    interaction.client.guilds.cache.has.mockReturnValue(false);
    await remindSlash.handler({ interaction });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("servers I'm in") })
    );
    expect(execute).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO reminders"), expect.anything());
  });
});
