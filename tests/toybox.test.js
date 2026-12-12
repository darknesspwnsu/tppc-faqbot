import { describe, it, expect, vi, beforeEach } from "vitest";
import { MessageFlags, PermissionsBitField, PermissionFlagsBits } from "discord.js";

vi.mock("../auth.js", () => ({
  isAdminOrPrivileged: vi.fn(() => false),
}));

import { registerToybox } from "../toybox.js";
import { isAdminOrPrivileged } from "../auth.js";

beforeEach(() => {
  isAdminOrPrivileged.mockReturnValue(false);
});

function makeRegister() {
  const handlers = {};
  const slashHandlers = {};
  const slashDefinitions = {};
  let listener = null;
  const register = (cmd, handler, _help, opts = {}) => {
    handlers[cmd] = handler;
    const aliases = Array.isArray(opts.aliases) ? opts.aliases : [];
    for (const alias of aliases) {
      if (!alias) continue;
      handlers[String(alias)] = handler;
    }
  };
  register.expose = ({ name, handler, opts = {} }) => {
    handlers[`!${name}`] = handler;
    handlers[`?${name}`] = handler;
    const aliases = Array.isArray(opts.aliases) ? opts.aliases : [];
    for (const alias of aliases) {
      const base = String(alias || "").trim().replace(/^!|\?/, "");
      if (!base) continue;
      handlers[`!${base}`] = handler;
      handlers[`?${base}`] = handler;
    }
  };
  register.listener = (fn) => {
    listener = fn;
  };
  register.slash = (def, handler, opts = {}) => {
    slashHandlers[def.name] = handler;
    slashDefinitions[def.name] = { def, opts };
  };
  return { register, handlers, slashHandlers, slashDefinitions, getListener: () => listener };
}

function makeMessage({
  authorId = "u1",
  mentionId = null,
  content = "",
  bot = false,
} = {}) {
  return {
    author: { id: authorId, bot },
    content,
    mentions: {
      users: {
        first: () => (mentionId ? { id: mentionId } : null),
      },
    },
    channel: { send: vi.fn() },
    reply: vi.fn(),
    react: vi.fn(),
  };
}

describe("say command", () => {
  const channelId = "123456789012345678";

  beforeEach(() => {
    isAdminOrPrivileged.mockReturnValue(true);
  });

  function setup({ thread = false } = {}) {
    const { register, handlers } = makeRegister();
    registerToybox(register);
    const channel = {
      id: channelId,
      guildId: "g1",
      isSendable: () => true,
      isThread: () => thread,
      permissionsFor: vi.fn(() => new PermissionsBitField([
        PermissionFlagsBits.ViewChannel,
        thread ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages,
      ])),
      send: vi.fn(async () => ({})),
    };
    const message = makeMessage();
    message.guildId = "g1";
    message.guild = { id: "g1", channels: { fetch: vi.fn(async () => channel) } };
    message.client = { user: { id: "bot1" } };
    return { message, channel, run: (rest) => handlers["!say"]({ message, rest }) };
  }

  it.each([false, true])("posts to a destination with thread=%s and confirms delivery", async (thread) => {
    const { message, channel, run } = setup({ thread });

    await run(`${channelId} Hello, world!`);

    expect(message.guild.channels.fetch).toHaveBeenCalledWith(channelId);
    expect(channel.permissionsFor).toHaveBeenCalledWith(message.client.user);
    expect(channel.send).toHaveBeenCalledExactlyOnceWith("Hello, world!");
    expect(message.reply).toHaveBeenCalledExactlyOnceWith(`✅ Sent to <#${channelId}>.`);
    expect(message.channel.send).not.toHaveBeenCalled();
  });

  it("silently rejects users without admin or privileged access", async () => {
    const { message, channel, run } = setup();
    isAdminOrPrivileged.mockReturnValue(false);

    await run(`${channelId} Hello`);

    expect(message.guild.channels.fetch).not.toHaveBeenCalled();
    expect(channel.send).not.toHaveBeenCalled();
    expect(message.reply).not.toHaveBeenCalled();
  });

  it("ignores DMs even if the authorization check would pass", async () => {
    const { message, channel, run } = setup();
    const fetch = message.guild.channels.fetch;
    message.guild = null;
    message.guildId = null;

    await run(`${channelId} Hello`);

    expect(fetch).not.toHaveBeenCalled();
    expect(channel.send).not.toHaveBeenCalled();
    expect(message.reply).not.toHaveBeenCalled();
  });

  it.each([undefined, "", "Hello everyone", "not-an-id Hello", channelId, `${channelId}\n  `])(
    "explains usage for invalid input %j",
    async (rest) => {
      const { message, channel, run } = setup();

      await run(rest);

      expect(message.reply).toHaveBeenCalledWith("Usage: `!say <channel/thread> <message>`");
      expect(message.guild.channels.fetch).not.toHaveBeenCalled();
      expect(channel.send).not.toHaveBeenCalled();
    }
  );

  it("preserves multiline text and Discord formatting", async () => {
    const { channel, run } = setup();
    const content = "**Hello!**\n\n  Indented line\n<@123456789012345679> !rig";

    await run(`${channelId}\t${content}`);

    expect(channel.send).toHaveBeenCalledExactlyOnceWith(content);
  });

  it("accepts 2,000 characters and rejects longer messages before fetching", async () => {
    const { message, channel, run } = setup();
    await run(`${channelId} ${"a".repeat(2000)}`);
    expect(channel.send).toHaveBeenCalledExactlyOnceWith("a".repeat(2000));

    vi.clearAllMocks();
    await run(`${channelId} ${"a".repeat(2001)}`);
    expect(message.reply).toHaveBeenCalledWith("The message must be 2,000 characters or fewer.");
    expect(message.guild.channels.fetch).not.toHaveBeenCalled();
    expect(channel.send).not.toHaveBeenCalled();
  });

  it.each(["missing", "unsendable", "other-server", "dm"])(
    "rejects a %s destination",
    async (kind) => {
      const { message, channel, run } = setup();
      if (kind === "missing") message.guild.channels.fetch.mockResolvedValue(null);
      if (kind === "unsendable") channel.isSendable = () => false;
      if (kind === "other-server") channel.guildId = "g2";
      if (kind === "dm") channel.guildId = null;

      await run(`${channelId} Hello`);

      expect(channel.send).not.toHaveBeenCalled();
      expect(message.reply).toHaveBeenCalledExactlyOnceWith(
        "I couldn't find a messageable channel or thread with that ID or name in this server."
      );
    }
  );

  it("handles inaccessible channels without throwing", async () => {
    const { message, channel, run } = setup();
    message.guild.channels.fetch.mockRejectedValue(new Error("Missing access"));

    await run(`${channelId} Hello`);

    expect(channel.send).not.toHaveBeenCalled();
    expect(message.reply).toHaveBeenCalledExactlyOnceWith(
      "I couldn't find a messageable channel or thread with that ID or name in this server."
    );
  });

  it.each([
    [false, [PermissionFlagsBits.ViewChannel]],
    [true, [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]],
    [false, [PermissionFlagsBits.SendMessages]],
    [false, null],
  ])("requires destination view/send access (thread=%s, permissions=%s)", async (thread, flags) => {
    const { message, channel, run } = setup({ thread });
    channel.permissionsFor.mockReturnValue(flags ? new PermissionsBitField(flags) : null);

    await run(`${channelId} Hello`);

    expect(channel.send).not.toHaveBeenCalled();
    expect(message.reply).toHaveBeenCalledExactlyOnceWith(
      "I need permission to view and send messages in that channel or thread."
    );
  });

  it("reports send failures without confirming delivery", async () => {
    const { message, channel, run } = setup({ thread: true });
    channel.send.mockRejectedValue(new Error("Thread is locked"));

    await run(`${channelId} Hello`);

    expect(message.reply).toHaveBeenCalledExactlyOnceWith(
      "I couldn't send the message. Check my access and whether the thread is locked or archived."
    );
  });

  it("does not report failed delivery if only the acknowledgement fails", async () => {
    const { message, channel, run } = setup();
    message.reply.mockRejectedValue(new Error("Source channel disappeared"));

    await expect(run(`${channelId} Hello`)).rejects.toThrow("Source channel disappeared");

    expect(channel.send).toHaveBeenCalledExactlyOnceWith("Hello");
    expect(message.reply).toHaveBeenCalledTimes(1);
  });
});

describe("say slash command", () => {
  const channelId = "123456789012345678";

  beforeEach(() => {
    isAdminOrPrivileged.mockReturnValue(true);
  });

  function setup({ thread = false, targetId = channelId, content = "Hello, world!", replyTo = null, ping = null, silent = null } = {}) {
    const { register, slashHandlers, slashDefinitions } = makeRegister();
    registerToybox(register);
    const channel = {
      id: channelId,
      guildId: "g1",
      isSendable: () => true,
      isThread: () => thread,
      permissionsFor: vi.fn(() => new PermissionsBitField([
        PermissionFlagsBits.ViewChannel,
        thread ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages,
      ])),
      send: vi.fn(async () => ({})),
    };
    const user = { id: "u1", bot: false };
    const memberPermissions = new PermissionsBitField([PermissionFlagsBits.Administrator]);
    const interaction = {
      user,
      guildId: "g1",
      channelId,
      channel,
      guild: { id: "g1", channels: { fetch: vi.fn(async () => channel) } },
      member: { user, permissions: memberPermissions, roles: { cache: new Map() } },
      memberPermissions,
      client: { user: { id: "bot1" } },
      options: {
        getString: vi.fn((name) => ({ channel_id: targetId, message: content, reply_to: replyTo })[name] ?? null),
        getBoolean: vi.fn((name) => ({ ping, silent })[name] ?? null),
        getAttachment: vi.fn(() => null),
      },
      reply: vi.fn(async () => ({})),
      deferReply: vi.fn(async () => ({})),
      editReply: vi.fn(async () => ({})),
    };
    return {
      interaction,
      channel,
      definition: slashDefinitions.say,
      run: () => slashHandlers.say({ interaction }),
    };
  }

  it("registers a guild-only slash command with required text and optional destination, reply controls and attachments", () => {
    const { definition } = setup();

    expect(definition.def).toMatchObject({ name: "say", dm_permission: false });
    expect(definition.def.options).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "channel_id", type: 3, min_length: 1, max_length: 101 }),
      expect.objectContaining({ name: "message", type: 3, required: true, min_length: 1, max_length: 2000 }),
      expect.objectContaining({ name: "reply_to", type: 3, min_length: 17, max_length: 20 }),
      expect.objectContaining({ name: "ping", type: 5 }),
      expect.objectContaining({ name: "silent", type: 5 }),
      expect.objectContaining({ name: "file", type: 11 }),
      expect.objectContaining({ name: "file_2", type: 11 }),
    ]));
    for (const name of ["channel_id", "reply_to", "ping", "silent", "file", "file_2"]) {
      expect(definition.def.options.find((option) => option.name === name).required).not.toBe(true);
    }
    expect(definition.opts).toMatchObject({ admin: true, adminCategory: "Fun" });
  });

  it.each([false, true])("privately confirms delivery to a destination with thread=%s", async (thread) => {
    const content = "**Hello!**\n\n  Indented line\n<@123456789012345679>";
    const { interaction, channel, run } = setup({ thread, content });

    await run();

    expect(isAdminOrPrivileged).toHaveBeenCalledWith(interaction);
    expect(interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.deferReply.mock.invocationCallOrder[0]).toBeLessThan(
      interaction.guild.channels.fetch.mock.invocationCallOrder[0]
    );
    expect(interaction.guild.channels.fetch).toHaveBeenCalledWith(channelId);
    expect(channel.permissionsFor).toHaveBeenCalledWith(interaction.client.user);
    expect(channel.send).toHaveBeenCalledExactlyOnceWith(content);
    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith({ content: `✅ Sent to <#${channelId}>.` });
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  it.each(["unauthorized", "dm"])("privately rejects %s invocation before looking up the destination", async (kind) => {
    const { interaction, channel, run } = setup();
    const fetch = interaction.guild.channels.fetch;
    if (kind === "unauthorized") isAdminOrPrivileged.mockReturnValue(false);
    if (kind === "dm") {
      interaction.guild = null;
      interaction.guildId = null;
    }

    await run();

    expect(interaction.reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      flags: MessageFlags.Ephemeral,
      content: expect.any(String),
    }));
    expect(interaction.deferReply).not.toHaveBeenCalled();
    expect(interaction.editReply).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(channel.send).not.toHaveBeenCalled();
  });

  it.each([
    { targetId: "  " },
    { targetId: "not-an-id" },
    { targetId: "1234567890123456" },
    { targetId: "123456789012345678901" },
    { content: "" },
    { content: " \n\t " },
  ])("privately rejects invalid ID/text before fetching or sending (%s)", async (input) => {
    const { interaction, channel, run } = setup(input);

    await run();

    expect(interaction.reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      flags: MessageFlags.Ephemeral,
      content: expect.any(String),
    }));
    expect(interaction.guild.channels.fetch).not.toHaveBeenCalled();
    expect(channel.send).not.toHaveBeenCalled();
    expect(interaction.deferReply).not.toHaveBeenCalled();
    expect(interaction.editReply).not.toHaveBeenCalled();
  });

  it("accepts 2,000 characters and privately rejects longer messages before fetching", async () => {
    const content = "a".repeat(2000);
    const { interaction, channel, run } = setup({ content });

    await run();

    expect(channel.send).toHaveBeenCalledExactlyOnceWith(content);

    vi.clearAllMocks();
    interaction.options.getString.mockImplementation((name) => ({
      message: "a".repeat(2001), channel_id: channelId,
    })[name] ?? null);
    await run();
    expect(interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith({ content: "The message must be 2,000 characters or fewer." });
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(interaction.guild.channels.fetch).not.toHaveBeenCalled();
    expect(channel.send).not.toHaveBeenCalled();
  });

  it.each(["fetch", "wrong-guild", "permissions", "send"])("keeps %s failure feedback private", async (kind) => {
    const { interaction, channel, run } = setup({ thread: true });
    if (kind === "fetch") interaction.guild.channels.fetch.mockRejectedValue(new Error("Missing access"));
    if (kind === "wrong-guild") channel.guildId = "g2";
    if (kind === "permissions") channel.permissionsFor.mockReturnValue(new PermissionsBitField([
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
    ]));
    if (kind === "send") channel.send.mockRejectedValue(new Error("Thread is locked"));

    await run();

    expect(interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith({
      content: kind === "fetch" || kind === "wrong-guild"
        ? "I couldn't find a messageable channel or thread with that ID or name in this server."
        : kind === "permissions"
          ? "I need permission to view and send messages in that channel or thread."
          : "I couldn't send the message. Check my access and whether the thread is locked or archived.",
    });
    if (kind !== "send") expect(channel.send).not.toHaveBeenCalled();
  });

  it("does not send if the private acknowledgement cannot be established", async () => {
    const { interaction, channel, run } = setup();
    interaction.deferReply.mockRejectedValue(new Error("Unknown interaction"));

    await expect(run()).rejects.toThrow("Unknown interaction");

    expect(interaction.guild.channels.fetch).not.toHaveBeenCalled();
    expect(channel.send).not.toHaveBeenCalled();
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(interaction.editReply).not.toHaveBeenCalled();
  });
});

describe("toybox commands", () => {
  it("rig blesses mentioned or author user", async () => {
    const { register, handlers } = makeRegister();
    registerToybox(register);

    const message = makeMessage({ authorId: "a1", mentionId: "u2" });
    await handlers["!rig"]({ message });

    expect(message.channel.send).toHaveBeenCalledWith("<@u2> has now been blessed by rngesus.");
  });

  it("rig supports the bless alias", async () => {
    const { register, handlers } = makeRegister();
    registerToybox(register);

    const message = makeMessage({ authorId: "a1", mentionId: "u2" });
    await handlers["!bless"]({ message });

    expect(message.channel.send).toHaveBeenCalledWith("<@u2> has now been blessed by rngesus.");
  });

  it("curse blocks missing or self targets", async () => {
    const { register, handlers } = makeRegister();
    registerToybox(register);

    const message = makeMessage({ authorId: "u1" });
    await handlers["!curse"]({ message });
    expect(message.reply).toHaveBeenCalledWith("You must curse someone else (mention a user).");

    const selfTarget = makeMessage({ authorId: "u1", mentionId: "u1" });
    await handlers["!curse"]({ message: selfTarget });
    expect(selfTarget.reply).toHaveBeenCalledWith(
      "You can't curse yourself. Why would you want to do that?"
    );
  });

  it("slap validates target", async () => {
    const { register, handlers } = makeRegister();
    registerToybox(register);

    const message = makeMessage({ authorId: "u1", mentionId: "u2" });
    await handlers["!slap"]({ message });

    expect(message.channel.send).toHaveBeenCalledWith(
      "_<@u1> slaps <@u2> around a bit with a large trout._"
    );
  });

  it("slap blocks self targets", async () => {
    const { register, handlers } = makeRegister();
    registerToybox(register);

    const message = makeMessage({ authorId: "u1", mentionId: "u1" });
    await handlers["!slap"]({ message });

    expect(message.reply).toHaveBeenCalledWith("You can't slap yourself. Try someone else.");
  });

  it("m8ball requires a question", async () => {
    const { register, handlers } = makeRegister();
    registerToybox(register);

    const message = makeMessage({ authorId: "u1" });
    await handlers["!m8ball"]({ message, rest: "" });

    expect(message.reply).toHaveBeenCalledWith("Usage: `!m8ball <question>`");
  });

  it("m8ball replies with a configured response", async () => {
    const { register, handlers } = makeRegister();
    registerToybox(register);

    const rand = vi.spyOn(Math, "random").mockReturnValue(0);
    const message = makeMessage({ authorId: "u1" });
    await handlers["!m8ball"]({ message, rest: "Will I win?" });

    const replyArg = message.reply.mock.calls[0][0];
    expect(replyArg.content).toBe("🎱 It is certain");
    rand.mockRestore();
  });

  it("m8ball supports the 8ball alias", async () => {
    const { register, handlers } = makeRegister();
    registerToybox(register);

    const rand = vi.spyOn(Math, "random").mockReturnValue(0);
    const message = makeMessage({ authorId: "u1" });
    await handlers["!8ball"]({ message, rest: "Will I win?" });

    const replyArg = message.reply.mock.calls[0][0];
    expect(replyArg.content).toBe("🎱 It is certain");
    rand.mockRestore();
  });

  it("m8ball enforces a cooldown for normal users", async () => {
    const { register, handlers } = makeRegister();
    registerToybox(register);

    const now = vi
      .spyOn(Date, "now")
      .mockReturnValueOnce(100_000)
      .mockReturnValueOnce(101_000);

    const rand = vi.spyOn(Math, "random").mockReturnValue(0);
    const first = makeMessage({ authorId: "u1" });
    await handlers["!m8ball"]({ message: first, rest: "Will I win?" });

    const second = makeMessage({ authorId: "u1" });
    await handlers["!m8ball"]({ message: second, rest: "Again?" });

    expect(second.reply).toHaveBeenCalledWith(
      "⚠️ This command is on cooldown for another 14s!"
    );

    rand.mockRestore();
    now.mockRestore();
  });
});

describe("toybox listener", () => {
  it("reacts to intbkty messages", async () => {
    const { register, getListener } = makeRegister();
    registerToybox(register);

    const listener = getListener();
    const message = makeMessage({ content: "wow intbkty", authorId: "u1" });
    await listener({ message });

    expect(message.react).toHaveBeenCalledWith("👢");
  });

  it("ignores bot messages", async () => {
    const { register, getListener } = makeRegister();
    registerToybox(register);

    const listener = getListener();
    const message = makeMessage({ content: "intbkty", bot: true });
    await listener({ message });

    expect(message.react).not.toHaveBeenCalled();
  });
});
