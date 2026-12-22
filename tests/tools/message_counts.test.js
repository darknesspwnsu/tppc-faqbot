import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({
  getDb: vi.fn(),
}));

vi.mock("../../db.js", () => dbMocks);
vi.mock("../../configs/message_count_channels.js", () => ({
  MESSAGE_COUNT_CHANNELS_BY_GUILD: { g1: { channels: ["c1"], parentIds: ["p1"] } },
}));
vi.mock("node:fs/promises", () => ({
  default: {
    readFile: vi.fn(async () => "{}"),
  },
}));

import fs from "node:fs/promises";
let registerMessageCounts;

function makeRegister() {
  const calls = { listener: [], bang: [] };
  const register = (name, handler, help, opts) => calls.bang.push({ name, handler, help, opts });
  register.listener = (handler) => calls.listener.push(handler);
  register.slash = vi.fn();
  register.component = vi.fn();
  register.calls = calls;
  return register;
}

function makeMessage({
  guildId = "g1",
  channelId = "c1",
  parentId = null,
  isThread = false,
  content = "",
  authorId = "u1",
  bot = false,
  mentions = [],
  viewable = true,
} = {}) {
  return {
    guildId,
    channelId,
    channel: {
      viewable,
      parentId,
      isThread: () => Boolean(isThread),
    },
    content,
    author: { id: authorId, bot },
    mentions: {
      users: {
        first: () => (mentions.length ? { id: mentions[0] } : null),
      },
    },
    reply: vi.fn(async () => {}),
    guild: {
      members: {
        fetch: vi.fn(async () => new Map()),
      },
      client: {
        users: {
          fetch: vi.fn(async (id) => ({ username: `user-${id}` })),
        },
      },
    },
  };
}

describe("tools/message_counts", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    fs.readFile.mockReset().mockResolvedValue("{}");
    ({ registerMessageCounts } = await import("../../tools/message_counts.js"));
  });

  it("increments counts only in tracked channels", async () => {
    const execute = vi.fn(async () => [[]]);
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerMessageCounts(register);

    const listener = register.calls.listener[0];
    const tracked = makeMessage({ channelId: "c1" });
    const untracked = makeMessage({ channelId: "c2" });

    await listener({ message: tracked });
    await listener({ message: untracked });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO message_counts"),
      ["g1", "u1"]
    );
  });

  it("counts messages in tracked forum threads", async () => {
    const execute = vi.fn(async () => [[]]);
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerMessageCounts(register);

    const listener = register.calls.listener[0];
    const thread = makeMessage({ channelId: "t1", isThread: true, parentId: "p1" });
    const otherThread = makeMessage({ channelId: "t2", isThread: true, parentId: "p2" });

    await listener({ message: thread });
    await listener({ message: otherThread });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO message_counts"),
      ["g1", "u1"]
    );
  });

  it("skips counting when the message is a command", async () => {
    const execute = vi.fn(async () => [[]]);
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerMessageCounts(register);
    const listener = register.calls.listener[0];

    const tracked = makeMessage({ channelId: "c1", content: "!count" });
    await listener({ message: tracked, isCommand: true });

    expect(execute).not.toHaveBeenCalled();
  });

  it("returns counts and full-server ranks for self and tagged users", async () => {
    const execute = vi.fn(async (sql, params) => {
      expect(sql).toMatch(/ROW_NUMBER\(\)\s+OVER/i);
      expect(sql).toContain("WHERE guild_id = ?");
      expect(sql).toContain("user_id = ?");
      expect(sql).toMatch(/count\s*>\s*0/);
      return [[params[1] === "u2" ? { count: 42, rank_position: 3 } : { count: 7, rank_position: 125 }]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerMessageCounts(register);
    const cmd = register.calls.bang.find((c) => c.name === "!count");
    expect(cmd.opts.aliases).toEqual(expect.arrayContaining(["!yap", "!activity"]));

    const msgSelf = makeMessage();
    await cmd.handler({ message: msgSelf, rest: "" });
    expect(msgSelf.reply).toHaveBeenCalledExactlyOnceWith("<@u1> has a message count of **7** messages! (Server rank: **#125**)");
    expect(execute).toHaveBeenLastCalledWith(expect.any(String), ["g1", "u1"]);

    const msgTagged = makeMessage({ mentions: ["u2"] });
    await cmd.handler({ message: msgTagged, rest: "<@u2>" });
    expect(msgTagged.reply).toHaveBeenCalledExactlyOnceWith("<@u2> has a message count of **42** messages! (Server rank: **#3**)");
    expect(execute).toHaveBeenLastCalledWith(expect.any(String), ["g1", "u2"]);
  });

  it("shows zero-count members as unranked instead of assigning them first place", async () => {
    dbMocks.getDb.mockReturnValue({ execute: vi.fn(async () => [[]]) });
    const register = makeRegister();
    registerMessageCounts(register);
    const cmd = register.calls.bang.find(c => c.name === "!count");
    const message = makeMessage();

    await cmd.handler({ message, rest: "" });

    expect(message.reply).toHaveBeenCalledExactlyOnceWith("<@u1> has a message count of **0** messages! (Server rank: **Unranked**)");
  });

  it("scopes normal ranks to the invoking server and breaks equal-count ties by numeric user ID", async () => {
    const execute = vi.fn(async (sql, [guildId, userId]) => {
      expect(sql.replace(/\s+/g, " ")).toMatch(/ORDER BY count DESC, CHAR_LENGTH\(user_id\), user_id/);
      return [[{ count: guildId === "g2" ? 1 : 20, rank_position: guildId === "g2" ? 1 : userId === "10" ? 2 : 1 }]];
    });
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerMessageCounts(register);
    const cmd = register.calls.bang.find(c => c.name === "!count");
    const first = makeMessage({ authorId: "2" });
    const tied = makeMessage({ authorId: "10" });
    const otherGuild = makeMessage({ guildId: "g2", authorId: "10" });

    await cmd.handler({ message: first, rest: "" });
    await cmd.handler({ message: tied, rest: "" });
    await cmd.handler({ message: otherGuild, rest: "" });

    expect(first.reply.mock.lastCall[0]).toContain("Server rank: **#1**");
    expect(tied.reply.mock.lastCall[0]).toContain("Server rank: **#2**");
    expect(otherGuild.reply.mock.lastCall[0]).toContain("**1** message! (Server rank: **#1**");
    expect(execute).toHaveBeenLastCalledWith(expect.any(String), ["g2", "10"]);
  });

  it("combines overlapping Spectreon and Flareon counts before ranking self and tagged users", async () => {
    fs.readFile.mockResolvedValueOnce(JSON.stringify({ g1: { "2": 5, "10": 2 }, g2: { "999": 999999 } }));
    const execute = vi.fn(async () => [[{ user_id: "2", count: 7 }, { user_id: "10", count: 9 }]]);
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerMessageCounts(register);
    const cmd = register.calls.bang.find((c) => c.name === "!count");
    const self = makeMessage({ authorId: "2" });
    const tagged = makeMessage({ authorId: "2", mentions: ["10"] });

    await cmd.handler({ message: self, rest: "overall" });
    await cmd.handler({ message: tagged, rest: "<@10> overall" });

    expect(self.reply).toHaveBeenCalledExactlyOnceWith("<@2> has a message count of **12** messages! (Server rank: **#1**, overall)");
    expect(tagged.reply).toHaveBeenCalledExactlyOnceWith("<@10> has a message count of **11** messages! (Server rank: **#2**, overall)");
    expect(execute).toHaveBeenLastCalledWith(expect.stringContaining("SELECT user_id, count"), ["g1"]);
    expect(execute.mock.lastCall[0]).not.toMatch(/\bLIMIT\b/i);
  });

  it("ranks legacy-only members and excludes other servers' legacy counts", async () => {
    fs.readFile.mockResolvedValueOnce(JSON.stringify({ g1: { "2": 100, "10": 50 }, g2: { "1": 999999 } }));
    dbMocks.getDb.mockReturnValue({ execute: vi.fn(async () => [[]]) });
    const register = makeRegister();
    registerMessageCounts(register);
    const cmd = register.calls.bang.find(c => c.name === "!count");
    const message = makeMessage({ authorId: "10" });

    await cmd.handler({ message, rest: "overall" });

    expect(message.reply).toHaveBeenCalledExactlyOnceWith("<@10> has a message count of **50** messages! (Server rank: **#2**, overall)");
  });

  it("waits for the same first legacy read when overall requests arrive together", async () => {
    let resolveLegacy;
    const legacyRead = new Promise(resolve => { resolveLegacy = resolve; });
    fs.readFile.mockReturnValueOnce(legacyRead);
    const execute = vi.fn(async () => [[{ user_id: "2", count: 7 }, { user_id: "10", count: 9 }]]);
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerMessageCounts(register);
    const cmd = register.calls.bang.find(c => c.name === "!count");
    const first = makeMessage({ authorId: "2" });
    const second = makeMessage({ authorId: "10" });

    const requests = [
      cmd.handler({ message: first, rest: "overall" }),
      cmd.handler({ message: second, rest: "overall" }),
    ];
    await new Promise(resolve => setImmediate(resolve));
    const repliesBeforeLegacyArrives = [first.reply.mock.calls.length, second.reply.mock.calls.length];
    resolveLegacy(JSON.stringify({ g1: { "2": 5, "10": 2 } }));
    await Promise.all(requests);

    expect(repliesBeforeLegacyArrives).toEqual([0, 0]);
    expect(fs.readFile).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(first.reply).toHaveBeenCalledExactlyOnceWith("<@2> has a message count of **12** messages! (Server rank: **#1**, overall)");
    expect(second.reply).toHaveBeenCalledExactlyOnceWith("<@10> has a message count of **11** messages! (Server rank: **#2**, overall)");
  });

  it("uses numeric-ID tie ordering for combined overall counts", async () => {
    fs.readFile.mockResolvedValueOnce(JSON.stringify({ g1: { "2": 20, "100": 10 } }));
    dbMocks.getDb.mockReturnValue({ execute: vi.fn(async () => [[{ user_id: "100", count: 10 }, { user_id: "10", count: 20 }]]) });
    const register = makeRegister();
    registerMessageCounts(register);
    const cmd = register.calls.bang.find(c => c.name === "!count");

    for (const [index, authorId] of ["2", "10", "100"].entries()) {
      const message = makeMessage({ authorId });
      await cmd.handler({ message, rest: "overall" });
      expect(message.reply.mock.lastCall[0]).toContain(`**20** messages! (Server rank: **#${index + 1}**, overall)`);
    }
  });

  it("reports an overall rank outside the displayed top ten", async () => {
    const counts = Array.from({ length: 125 }, (_, i) => ({ user_id: String(i + 1), count: 126 - i }));
    const execute = vi.fn(async () => [counts]);
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerMessageCounts(register);
    const cmd = register.calls.bang.find(c => c.name === "!count");
    const message = makeMessage({ authorId: "125" });

    await cmd.handler({ message, rest: "overall" });

    expect(message.reply.mock.lastCall[0]).toContain("**2** messages! (Server rank: **#125**, overall)");
    expect(execute.mock.lastCall[0]).not.toMatch(/\bLIMIT\b/i);
  });

  it("merges complete sources before selecting overall leaders and keeps rank out of leaderboard cards", async () => {
    const current = [...Array.from({ length: 10 }, (_, i) => ({ user_id: String(100 + i), count: 110 - i })), { user_id: "9", count: 99 }];
    const legacy = Object.fromEntries([...Array.from({ length: 10 }, (_, i) => [String(200 + i), 110 - i]), ["9", 99]]);
    fs.readFile.mockResolvedValueOnce(JSON.stringify({ g1: legacy }));
    const execute = vi.fn(async sql => {
      const limit = /LIMIT\s+(\d+)/i.exec(sql);
      return [limit ? current.slice(0, Number(limit[1])) : current];
    });
    dbMocks.getDb.mockReturnValue({ execute });
    const register = makeRegister();
    registerMessageCounts(register);
    const cmd = register.calls.bang.find(c => c.name === "!count");
    const personal = makeMessage({ authorId: "9" });
    const leaderboard = makeMessage({ authorId: "9" });

    await cmd.handler({ message: personal, rest: "overall" });
    await cmd.handler({ message: leaderboard, rest: "lb overall" });

    expect(personal.reply.mock.lastCall[0]).toContain("**198** messages! (Server rank: **#1**, overall)");
    const card = leaderboard.reply.mock.lastCall[0];
    expect(card.embeds[0].description.split("\n")).toHaveLength(10);
    expect(card.embeds[0].description.split("\n")[0]).toBe("🥇 user-9 — **198 messages**");
    expect(card.embeds[0].footer.text).toBe("Spectreon + Flareon message counts · This server");
    expect(JSON.stringify(card)).not.toContain("Server rank");
    for (const [sql] of execute.mock.calls) expect(sql).not.toMatch(/\bLIMIT\b/i);
  });

  it.each(["yap", "count"])("keeps !lb %s and the overall results free of panels", async name => {
    dbMocks.getDb.mockReturnValue({ execute: vi.fn(async () => [[]]) });
    const register = makeRegister();
    registerMessageCounts(register);
    const cmd = register.calls.bang.find(c => c.name === "!count");
    const message = makeMessage({ content: `!lb ${name}` });
    await cmd.handler({ message, rest: "lb" });
    expect(message.reply.mock.lastCall[0]).not.toHaveProperty("components");

    message.content += " overall";
    await cmd.handler({ message, rest: "lb overall" });
    expect(message.reply.mock.lastCall[0]).not.toHaveProperty("components");
  });

  it("keeps zero overall counts unranked", async () => {
    fs.readFile.mockResolvedValueOnce(JSON.stringify({ g1: { "123": 0 } }));
    dbMocks.getDb.mockReturnValue({ execute: vi.fn(async () => [[{ user_id: "123", count: 0 }]]) });
    const register = makeRegister();
    registerMessageCounts(register);
    const cmd = register.calls.bang.find(c => c.name === "!count");
    const message = makeMessage({ authorId: "123" });
    await cmd.handler({ message, rest: "overall" });
    expect(message.reply.mock.lastCall[0]).toContain("**0** messages! (Server rank: **Unranked**, overall)");
  });

  it.each(["leaderboard", "lb", "LB", "lb overall", "overall lb"])("renders the Yap %s leaderboard without mentions", async (rest) => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT user_id, count")) {
        return [[
          { user_id: "u1", count: 10 },
          { user_id: "u2", count: 9 },
        ]];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerMessageCounts(register);
    const cmd = register.calls.bang.find((c) => c.name === "!count");
    expect(cmd.opts.aliases).toContain("!yap");

    const message = makeMessage({ content: `!yap ${rest}` });
    await cmd.handler({ message, rest });

    expect(execute).toHaveBeenCalledWith(expect.stringContaining("SELECT user_id, count"), ["g1"]);
    const output = message.reply.mock.calls[0][0];
    expect(output).not.toHaveProperty("components");
    expect(output.embeds[0].title).toBe("🗣️ Yap leaderboard");
    expect(output.embeds[0].description).toContain("🥇 user-u1 — **");
    expect(output.embeds[0].description).not.toContain("<@");
    expect(output.embeds[0].footer.text).toBe(rest.includes("overall")
      ? "Spectreon + Flareon message counts · This server"
      : "Spectreon message counts · This server");
    expect(output.allowedMentions).toEqual({ parse: [], repliedUser: false });
    expect(JSON.stringify(output)).not.toContain("Server rank");
  });
});
