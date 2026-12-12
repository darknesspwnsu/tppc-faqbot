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
import { registerMessageCounts } from "../../tools/message_counts.js";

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
  beforeEach(() => {
    vi.clearAllMocks();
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

  it("returns counts for self and tagged users", async () => {
    const execute = vi.fn(async (sql, params) => {
      if (sql.includes("SELECT count FROM message_counts")) {
        if (params[1] === "u2") return [[{ count: 42 }]];
        return [[{ count: 7 }]];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerMessageCounts(register);
    const cmd = register.calls.bang.find((c) => c.name === "!count");

    const msgSelf = makeMessage();
    await cmd.handler({ message: msgSelf, rest: "" });
    expect(msgSelf.reply).toHaveBeenCalledWith(expect.stringContaining("message count of **7** messages"));

    const msgTagged = makeMessage({ mentions: ["u2"] });
    await cmd.handler({ message: msgTagged, rest: "<@u2>" });
    expect(msgTagged.reply).toHaveBeenCalledWith(expect.stringContaining("message count of **42** messages"));
  });

  it("adds flareon counts when overall is requested", async () => {
    fs.readFile.mockResolvedValueOnce(
      JSON.stringify({ g1: { u1: 5 } })
    );
    const execute = vi.fn(async (sql) => {
      if (sql.includes("SELECT count FROM message_counts")) {
        return [[{ count: 7 }]];
      }
      return [[]];
    });
    dbMocks.getDb.mockReturnValue({ execute });

    const register = makeRegister();
    registerMessageCounts(register);
    const cmd = register.calls.bang.find((c) => c.name === "!count");

    const message = makeMessage({ content: "!count overall" });
    await cmd.handler({ message, rest: "overall" });

    expect(message.reply).toHaveBeenCalledWith(
      expect.stringContaining("message count of **12** messages")
    );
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
    expect(output.embeds[0].title).toBe("🗣️ Yap leaderboard");
    expect(output.embeds[0].description).toContain("🥇 user-u1 — **");
    expect(output.embeds[0].description).not.toContain("<@");
    expect(output.embeds[0].footer.text).toBe(rest.includes("overall")
      ? "Spectreon + Flareon message counts · This server"
      : "Spectreon message counts · This server");
    expect(output.allowedMentions).toEqual({ parse: [], repliedUser: false });
  });
});
