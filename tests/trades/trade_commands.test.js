import { describe, it, expect, vi, beforeEach } from "vitest";

const dbMocks = vi.hoisted(() => ({
  getUserText: vi.fn(),
  setUserText: vi.fn(),
  deleteUserText: vi.fn(),
}));

vi.mock("../../db.js", () => dbMocks);

import { registerTradeCommands } from "../../trades/trade_commands.js";

function makeRegister() {
  const calls = [];
  return {
    expose: (cfg) => calls.push(cfg),
    get calls() {
      return calls;
    },
  };
}

function getHandler(register, name) {
  return register.calls.find((c) => c.name === name)?.handler;
}

function makeMessage({
  guildId = "g1",
  authorId = "u1",
  mentions = [],
} = {}) {
  return {
    guild: { id: guildId },
    author: { id: authorId },
    channel: { send: vi.fn(async () => ({})) },
    reply: vi.fn(async () => ({})),
    mentions: {
      users: new Map(mentions.map((u) => [u.id, u])),
    },
  };
}

describe("trade_commands.js", () => {
  beforeEach(() => {
    dbMocks.getUserText.mockReset();
    dbMocks.setUserText.mockReset();
    dbMocks.deleteUserText.mockReset();
  });

  it("handles add for ft", async () => {
    const register = makeRegister();
    registerTradeCommands(register);

    const handler = getHandler(register, "ft");
    const message = makeMessage();

    await handler({ message, rest: "add pikachu", cmd: "?ft" });

    expect(dbMocks.setUserText).toHaveBeenCalledWith({
      guildId: "g1",
      userId: "u1",
      kind: "ft",
      text: "pikachu",
    });
    expect(message.reply).toHaveBeenCalledWith(
      expect.stringContaining("Trading list saved")
    );
  });

  it("handles del when list exists", async () => {
    const register = makeRegister();
    registerTradeCommands(register);

    const handler = getHandler(register, "lf");
    const message = makeMessage();

    dbMocks.getUserText.mockResolvedValueOnce("old list");

    await handler({ message, rest: "del", cmd: "?lf" });

    expect(dbMocks.deleteUserText).toHaveBeenCalledWith({
      guildId: "g1",
      userId: "u1",
      kind: "lf",
    });
    expect(message.reply).toHaveBeenCalledWith(
      expect.stringContaining("list cleared")
    );
  });

  it("handles append for ft with existing list", async () => {
    const register = makeRegister();
    registerTradeCommands(register);

    const handler = getHandler(register, "ft");
    const message = makeMessage();

    dbMocks.getUserText.mockResolvedValueOnce("pikachu");

    await handler({ message, rest: "append eevee", cmd: "?ft" });

    expect(dbMocks.setUserText).toHaveBeenCalledWith({
      guildId: "g1",
      userId: "u1",
      kind: "ft",
      text: "pikachu, eevee",
    });
    expect(message.reply).toHaveBeenCalledWith(
      expect.stringContaining("list updated")
    );
  });

  it("handles append when list is empty", async () => {
    const register = makeRegister();
    registerTradeCommands(register);

    const handler = getHandler(register, "lf");
    const message = makeMessage();

    dbMocks.getUserText.mockResolvedValueOnce(null);

    await handler({ message, rest: "append charmander", cmd: "?lf" });

    expect(dbMocks.setUserText).toHaveBeenCalledWith({
      guildId: "g1",
      userId: "u1",
      kind: "lf",
      text: "charmander",
    });
    expect(message.reply).toHaveBeenCalledWith(
      expect.stringContaining("list updated")
    );
  });

  it("renders mention lookups", async () => {
    const register = makeRegister();
    registerTradeCommands(register);

    const handler = getHandler(register, "ft");
    const message = makeMessage({
      mentions: [{ id: "u2" }, { id: "u3" }],
    });

    dbMocks.getUserText.mockResolvedValueOnce("a list");
    dbMocks.getUserText.mockResolvedValueOnce(null);

    await handler({ message, rest: "<@u2> <@u3>", cmd: "?ft" });

    expect(message.channel.send).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "<@u2> is trading: a list\n<@u3> has not set a list!",
        allowedMentions: { parse: [], users: ["u2", "u3"], roles: [] },
      })
    );
  });

  describe.each(["ft", "lf"])("%s line limit", (kind) => {
    function makeList(lineCount, separator = "\n") {
      return Array.from({ length: lineCount }, (_, i) => `pokemon ${i + 1}`).join(separator);
    }

    function setup(command = kind) {
      const register = makeRegister();
      registerTradeCommands(register);
      return { handler: getHandler(register, command), message: makeMessage() };
    }

    function expectLimitReply(message) {
      expect(message.reply).toHaveBeenCalledWith(expect.stringContaining("25 lines"));
      expect(message.reply).toHaveBeenCalledWith(expect.stringMatching(/shorten.*try again/i));
      expect(dbMocks.setUserText).not.toHaveBeenCalled();
      expect(dbMocks.deleteUserText).not.toHaveBeenCalled();
    }

    it.each([kind, `${kind}add`])("accepts exactly 25 lines through %s", async (command) => {
      const { handler, message } = setup(command);
      const text = makeList(25, "\r\n");
      const rest = command === kind ? `add ${text}` : text;

      await handler({ message, rest, cmd: `?${command}` });

      expect(dbMocks.setUserText).toHaveBeenCalledWith({
        guildId: "g1", userId: "u1", kind, text,
      });
    });

    it.each([kind, `${kind}add`])("rejects 26 lines through %s without replacing the list", async (command) => {
      const { handler, message } = setup(command);
      const text = makeList(26);
      const rest = command === kind ? `add ${text}` : text;

      await handler({ message, rest, cmd: `?${command}` });

      expectLimitReply(message);
    });

    it("counts interior blank lines toward the limit", async () => {
      const { handler, message } = setup();
      const text = `${makeList(24)}\n\npikachu`;

      await handler({ message, rest: `add ${text}`, cmd: `?${kind}` });

      expectLimitReply(message);
    });

    it("accepts an append whose resulting list has exactly 25 lines", async () => {
      const { handler, message } = setup();
      const existing = makeList(24);
      dbMocks.getUserText.mockResolvedValueOnce(existing);

      await handler({ message, rest: "append pikachu", cmd: `?${kind}` });

      expect(dbMocks.setUserText).toHaveBeenCalledWith({
        guildId: "g1", userId: "u1", kind, text: `${existing}\npikachu`,
      });
    });

    it("rejects an append that makes the resulting list exceed 25 lines", async () => {
      const { handler, message } = setup();
      dbMocks.getUserText.mockResolvedValueOnce(makeList(25));

      await handler({ message, rest: "append pikachu", cmd: `?${kind}` });

      expectLimitReply(message);
    });

    it("rejects more than 25 lines when appending to an empty list", async () => {
      const { handler, message } = setup();
      dbMocks.getUserText.mockResolvedValueOnce(null);

      await handler({ message, rest: `append ${makeList(26)}`, cmd: `?${kind}` });

      expectLimitReply(message);
    });

    it("keeps oversized existing lists readable without changing them", async () => {
      const { handler, message } = setup();
      const existing = makeList(26);
      dbMocks.getUserText.mockResolvedValueOnce(existing);

      await handler({ message, rest: "", cmd: `?${kind}` });

      expect(message.channel.send).toHaveBeenCalledWith(expect.objectContaining({
        content: `<@u1> ${kind === "ft" ? "is trading" : "is looking for"}: ${existing}`,
      }));
      expect(dbMocks.setUserText).not.toHaveBeenCalled();
      expect(dbMocks.deleteUserText).not.toHaveBeenCalled();
    });

    it("rejects appending to an oversized existing list", async () => {
      const { handler, message } = setup();
      dbMocks.getUserText.mockResolvedValueOnce(makeList(26));

      await handler({ message, rest: "append pikachu", cmd: `?${kind}` });

      expectLimitReply(message);
    });

    it("allows replacing an oversized existing list with a shorter list", async () => {
      const { handler, message } = setup();
      dbMocks.getUserText.mockResolvedValueOnce(makeList(26));
      const text = makeList(25);

      await handler({ message, rest: `add ${text}`, cmd: `?${kind}` });

      expect(dbMocks.setUserText).toHaveBeenCalledWith({
        guildId: "g1", userId: "u1", kind, text,
      });
    });

    it("allows deleting an oversized existing list", async () => {
      const { handler, message } = setup();
      dbMocks.getUserText.mockResolvedValueOnce(makeList(26));

      await handler({ message, rest: "del", cmd: `?${kind}` });

      expect(dbMocks.deleteUserText).toHaveBeenCalledWith({
        guildId: "g1", userId: "u1", kind,
      });
      expect(message.reply).toHaveBeenCalledWith(expect.stringContaining("list cleared"));
    });
  });
});
