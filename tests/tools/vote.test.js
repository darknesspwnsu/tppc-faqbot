import { describe, expect, it, vi } from "vitest";
import { Collection } from "discord.js";
import { registerVote } from "../../tools/vote.js";

function setup({ replyTo = false } = {}) {
  const register = vi.fn();
  registerVote(register);
  const [name, handler, help, opts = {}] = register.mock.calls[0];
  const target = {
    id: "100000000000000001",
    channelId: "c1",
    guildId: "g1",
    react: vi.fn(async () => ({})),
  };
  const message = {
    id: "100000000000000020",
    guild: { id: "g1" },
    guildId: "g1",
    channelId: "c1",
    author: { id: "ordinary-user", bot: false },
    member: { permissions: { has: () => false } },
    reference: replyTo ? { messageId: target.id, channelId: "c1", guildId: "g1" } : null,
    channel: {
      id: "c1",
      messages: {
        fetch: vi.fn(async (query) => typeof query === "string"
          ? target
          : new Collection([[target.id, target]])),
      },
    },
    reply: vi.fn(async () => ({})),
    delete: vi.fn(async () => ({})),
  };
  return { name, help, opts, message, target, run: (rest = "") => handler({ message, rest }) };
}

describe("vote command", () => {
  it("lets ordinary guild members add standard thumbs-up/down emoji to the previous message", async () => {
    const { name, opts, message, target, run } = setup();

    await run();

    expect(name).toBe("!vote");
    expect(opts.admin).not.toBe(true);
    expect(opts.allowOutsideAllowedChannels).not.toBe(true);
    expect(message.channel.messages.fetch).toHaveBeenCalledExactlyOnceWith({ limit: 1, before: message.id });
    expect(target.react.mock.calls).toEqual([["👍"], ["👎"]]);
    expect(message.delete).toHaveBeenCalledExactlyOnceWith();
    expect(message.reply).not.toHaveBeenCalled();
  });

  it("uses the exact replied-to message instead of searching recent history", async () => {
    const { message, target, run } = setup({ replyTo: true });

    await run();

    expect(message.channel.messages.fetch).toHaveBeenCalledExactlyOnceWith(target.id);
    expect(target.react).toHaveBeenCalledTimes(2);
    expect(message.delete).toHaveBeenCalledOnce();
  });

  it("awaits each reaction in order and deletes the invocation only after completion", async () => {
    const { message, target, run } = setup();
    let releaseFirst;
    let firstStarted;
    const started = new Promise((resolve) => { firstStarted = resolve; });
    target.react.mockImplementationOnce(() => {
      firstStarted();
      return new Promise((resolve) => { releaseFirst = resolve; });
    });

    const pending = run();
    await started;
    expect(target.react).toHaveBeenCalledExactlyOnceWith("👍");
    expect(message.delete).not.toHaveBeenCalled();
    releaseFirst();
    await pending;

    expect(target.react).toHaveBeenNthCalledWith(2, "👎");
    expect(message.delete.mock.invocationCallOrder[0]).toBeGreaterThan(target.react.mock.invocationCallOrder[1]);
    expect(message.reply).not.toHaveBeenCalled();
  });

  it.each([
    ["range A:E", ["🇦", "🇧", "🇨", "🇩", "🇪"]],
    ["range x:Z", ["🇽", "🇾", "🇿"]],
    ["RANGE b:b", ["🇧"]],
    ["range 1:5", ["1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣"]],
    ["range 0:2", ["0️⃣", "1️⃣", "2️⃣"]],
    ["range 9:10", ["9️⃣", "🔟"]],
    ["range 10:10", ["🔟"]],
  ])("adds inclusive ordered choices for %s", async (rest, emoji) => {
    const { message, target, run } = setup();

    await run(rest);

    expect(target.react.mock.calls).toEqual(emoji.map((item) => [item]));
    expect(message.delete).toHaveBeenCalledOnce();
    expect(message.reply).not.toHaveBeenCalled();
  });

  it("accepts exactly 20 choices", async () => {
    const { target, message, run } = setup();

    await run("range A:T");

    expect(target.react).toHaveBeenCalledTimes(20);
    expect(target.react).toHaveBeenNthCalledWith(1, "🇦");
    expect(target.react).toHaveBeenNthCalledWith(20, "🇹");
    expect(message.delete).toHaveBeenCalledOnce();
  });

  it.each([
    "range",
    "range E:A",
    "range 5:1",
    "range A:U",
    "range A:Z",
    "range A:AA",
    "range 0:11",
    "range -1:2",
    "range 11:11",
    "range 2.5:5",
    "range 1:A",
    "range A:1",
    "range A:E extra",
    "A:E",
    "something else",
  ])("rejects malformed, descending, out-of-bounds, or oversized input %j before fetching", async (rest) => {
    const { message, target, run } = setup();

    await run(rest);

    expect(message.reply).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Usage:"));
    expect(message.channel.messages.fetch).not.toHaveBeenCalled();
    expect(target.react).not.toHaveBeenCalled();
    expect(message.delete).not.toHaveBeenCalled();
  });

  it("ignores DMs", async () => {
    const { message, target, run } = setup();
    message.guild = null;
    message.guildId = null;

    await run();

    expect(message.channel.messages.fetch).not.toHaveBeenCalled();
    expect(target.react).not.toHaveBeenCalled();
    expect(message.delete).not.toHaveBeenCalled();
    expect(message.reply).not.toHaveBeenCalled();
  });

  it.each(["deleted", "fetch-failed"])("keeps the command and never falls back when a referenced message is %s", async (kind) => {
    const { message, target, run } = setup({ replyTo: true });
    if (kind === "deleted") message.channel.messages.fetch.mockResolvedValue(null);
    else message.channel.messages.fetch.mockRejectedValue(new Error("Unknown message"));

    await run();

    expect(message.channel.messages.fetch).toHaveBeenCalledExactlyOnceWith(target.id);
    expect(target.react).not.toHaveBeenCalled();
    expect(message.delete).not.toHaveBeenCalled();
    expect(message.reply).toHaveBeenCalledExactlyOnceWith("I couldn't find that replied-to message in this channel.");
  });

  it.each(["empty", "fetch-failed"])("reports %s history without deleting the command", async (kind) => {
    const { message, target, run } = setup();
    if (kind === "empty") message.channel.messages.fetch.mockResolvedValue(new Collection());
    else message.channel.messages.fetch.mockRejectedValue(new Error("Missing history access"));

    await run();

    expect(target.react).not.toHaveBeenCalled();
    expect(message.delete).not.toHaveBeenCalled();
    expect(message.reply).toHaveBeenCalledExactlyOnceWith("I couldn't find an earlier message in this channel to vote on.");
  });

  it.each([["channelId", "c2"], ["guildId", "g2"]])("rejects a reference outside source %s before fetching", async (field, value) => {
    const { message, target, run } = setup({ replyTo: true });
    message.reference[field] = value;

    await run();

    expect(message.channel.messages.fetch).not.toHaveBeenCalled();
    expect(target.react).not.toHaveBeenCalled();
    expect(message.delete).not.toHaveBeenCalled();
    expect(message.reply).toHaveBeenCalledExactlyOnceWith("I can only add votes to a message in this channel.");
  });

  it.each([["channelId", "c2"], ["guildId", "g2"]])("rejects a fetched target outside source %s", async (field, value) => {
    const { message, target, run } = setup();
    target[field] = value;

    await run();

    expect(target.react).not.toHaveBeenCalled();
    expect(message.delete).not.toHaveBeenCalled();
    expect(message.reply).toHaveBeenCalledExactlyOnceWith("I can only add votes to a message in this channel.");
  });

  it.each([1, 2])("keeps the invocation and reports incomplete voting when reaction %s fails", async (failedReaction) => {
    const { message, target, run } = setup();
    if (failedReaction === 2) target.react.mockResolvedValueOnce({});
    target.react.mockRejectedValueOnce(new Error("Missing emoji permissions"));

    await run();

    expect(target.react).toHaveBeenCalledTimes(failedReaction);
    expect(message.delete).not.toHaveBeenCalled();
    expect(message.reply).toHaveBeenCalledExactlyOnceWith(
      "I couldn't add all vote reactions. Check my reaction permissions and access to those emoji."
    );
  });

  it("reports successful votes separately when deleting the command fails", async () => {
    const { message, target, run } = setup();
    message.delete.mockRejectedValue(new Error("Missing ManageMessages"));

    await run();

    expect(target.react).toHaveBeenCalledTimes(2);
    expect(message.delete).toHaveBeenCalledOnce();
    expect(message.reply).toHaveBeenCalledExactlyOnceWith("Votes added, but I couldn't delete your command message.");
  });
});
