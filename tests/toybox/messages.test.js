import { beforeEach, describe, expect, it, vi } from "vitest";
import { Collection, MessageFlags, PermissionFlagsBits, PermissionsBitField } from "discord.js";

vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: vi.fn() }));

import { isAdminOrPrivileged } from "../../auth.js";
import { registerToybox } from "../../toybox.js";

const CHANNEL_ID = "123456789012345678";
const MESSAGE_ID = "234567890123456789";
const REFERENCES = [CHANNEL_ID, `<#${CHANNEL_ID}>`, "#general_chat"];

beforeEach(() => {
  isAdminOrPrivileged.mockReturnValue(true);
});

function setup({ thread = false } = {}) {
  const bang = {};
  const slash = {};
  const register = (name, handler, help, opts = {}) => {
    bang[name] = { handler, help, opts };
  };
  register.slash = (def, handler, opts = {}) => {
    slash[def.name] = { def, handler, opts };
  };
  register.expose = vi.fn();
  register.listener = vi.fn();
  register.onMessage = vi.fn();
  register.component = vi.fn();
  registerToybox(register);

  const targetMessage = {
    id: MESSAGE_ID,
    channelId: CHANNEL_ID,
    author: { id: "bot1" },
    webhookId: null,
    edit: vi.fn(async () => ({})),
  };
  const channel = {
    id: CHANNEL_ID,
    name: "general_chat",
    guildId: "g1",
    isSendable: () => true,
    isThread: () => thread,
    permissionsFor: vi.fn(() => new PermissionsBitField([
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.ReadMessageHistory,
      PermissionFlagsBits.AttachFiles,
      thread ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages,
    ])),
    send: vi.fn(async () => ({})),
    messages: { fetch: vi.fn(async () => targetMessage) },
  };
  const channels = new Collection([[channel.id, channel]]);
  const guild = {
    id: "g1",
    channels: {
      cache: channels,
      fetch: vi.fn(async (id) => id ? channels.get(id) ?? null : channels),
    },
  };
  const client = { user: { id: "bot1" } };
  const message = {
    guild,
    guildId: guild.id,
    client,
    author: { id: "privileged-user", bot: false },
    reply: vi.fn(async () => ({})),
  };
  const interaction = {
    guild,
    guildId: guild.id,
    channelId: channel.id,
    channel,
    client,
    user: { id: "privileged-user" },
    options: { getString: vi.fn(), getBoolean: vi.fn(), getAttachment: vi.fn() },
    reply: vi.fn(async () => ({})),
    deferReply: vi.fn(async () => ({})),
    editReply: vi.fn(async () => ({})),
  };
  return {
    bang, slash, message, interaction, channel, channels, targetMessage, guild,
    runBang: (name, rest) => bang[`!${name}`].handler({ message, rest }),
    runSlash: (name, values) => {
      interaction.options.getString.mockImplementation((key) => values[key] ?? null);
      interaction.options.getBoolean.mockImplementation((key) => values[key] ?? null);
      interaction.options.getAttachment.mockImplementation((key) => values[key] ?? null);
      return slash[name].handler({ interaction });
    },
  };
}

describe("message destination references", () => {
  it.each([false, true])("/say uses the invoking channel with thread=%s when the destination is omitted", async (thread) => {
    const ctx = setup({ thread });
    await ctx.runSlash("say", { message: "Hello!" });

    expect(ctx.channel.send).toHaveBeenCalledExactlyOnceWith("Hello!");
    expect(ctx.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(ctx.interaction.editReply).toHaveBeenCalledExactlyOnceWith({ content: `✅ Sent to <#${CHANNEL_ID}>.` });
  });

  it("uses an explicitly selected channel instead of the invoking channel", async () => {
    const ctx = setup();
    const selected = { ...ctx.channel, id: "345678901234567890", send: vi.fn() };
    ctx.channels.set(selected.id, selected);
    await ctx.runSlash("say", { channel_id: selected.id, message: "Hello!" });

    expect(selected.send).toHaveBeenCalledExactlyOnceWith("Hello!");
    expect(ctx.channel.send).not.toHaveBeenCalled();
  });

  it.each(REFERENCES)("say resolves %s for bang and private slash delivery", async (reference) => {
    const ctx = setup();
    const content = "**Hello**\n\n  An indented line";

    await ctx.runBang("say", `${reference} ${content}`);
    expect(ctx.channel.send).toHaveBeenCalledExactlyOnceWith(content);
    expect(ctx.message.reply).toHaveBeenCalledWith(`✅ Sent to <#${CHANNEL_ID}>.`);

    await ctx.runSlash("say", { channel_id: reference, message: content });
    expect(ctx.channel.send).toHaveBeenCalledTimes(2);
    expect(ctx.interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(ctx.interaction.editReply).toHaveBeenCalledWith({ content: `✅ Sent to <#${CHANNEL_ID}>.` });
    expect(ctx.interaction.reply).not.toHaveBeenCalled();
    if (reference.startsWith("#")) expect(ctx.guild.channels.fetch).toHaveBeenCalledWith();
    else expect(ctx.guild.channels.fetch).toHaveBeenCalledWith(CHANNEL_ID);
  });

  it.each(["say", "edit"])("%s refuses duplicate literal channel names", async (command) => {
    const ctx = setup();
    ctx.channels.set("345678901234567890", { ...ctx.channel, id: "345678901234567890" });

    await ctx.runBang(command, command === "say"
      ? "#general_chat hello"
      : `#general_chat ${MESSAGE_ID} replacement`);

    expect(ctx.channel.send).not.toHaveBeenCalled();
    expect(ctx.channel.messages.fetch).not.toHaveBeenCalled();
    expect(ctx.targetMessage.edit).not.toHaveBeenCalled();
    expect(ctx.message.reply).toHaveBeenCalledWith(expect.stringMatching(/mention|\bid\b/i));
  });

  it.each(["say", "edit"])("%s reports unknown literal channel names", async (command) => {
    const ctx = setup();
    await ctx.runBang(command, command === "say"
      ? "#unknown hello"
      : `#unknown ${MESSAGE_ID} replacement`);

    expect(ctx.channel.send).not.toHaveBeenCalled();
    expect(ctx.targetMessage.edit).not.toHaveBeenCalled();
    expect(ctx.message.reply).toHaveBeenCalledTimes(1);
  });

  it("slash channel fields permit literal names and mentions in Discord's UI", () => {
    const { slash } = setup();
    for (const name of ["say", "edit"]) {
      const option = slash[name].def.options.find((entry) => entry.name === "channel_id");
      expect(Boolean(option.required)).toBe(name === "edit");
      expect(option.min_length ?? 1).toBeLessThanOrEqual("#general_chat".length);
      expect(option.max_length ?? 6000).toBeGreaterThanOrEqual(`<#${CHANNEL_ID}>`.length);
    }
  });
});

describe("private slash say replies and notifications", () => {
  const values = { channel_id: CHANNEL_ID, message: "Hello!", reply_to: MESSAGE_ID };

  it("registers optional reply, ping, and silent fields after the required fields", () => {
    const { slash } = setup();
    expect(slash.say.def.options.map((option) => option.name)).toEqual([
      "message", "channel_id", "reply_to", "ping", "silent", "file", "file_2",
    ]);
    expect(slash.say.def.options).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "reply_to", type: 3, min_length: 17, max_length: 20 }),
      expect.objectContaining({ name: "ping", type: 5 }),
      expect.objectContaining({ name: "silent", type: 5 }),
      expect.objectContaining({ name: "file", type: 11 }),
      expect.objectContaining({ name: "file_2", type: 11 }),
    ]));
    for (const option of slash.say.def.options.slice(1)) expect(option.required).not.toBe(true);
    expect(slash.edit.def.options.map((option) => option.name)).toEqual([
      "channel_id", "message_id", "message",
    ]);
  });

  it.each([false, true])("replies in the selected destination with thread=%s, without a ping by default", async (thread) => {
    const ctx = setup({ thread });
    ctx.targetMessage.author.id = "human1";
    ctx.interaction.channelId = "345678901234567890";

    await ctx.runSlash("say", values);

    expect(ctx.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(ctx.channel.messages.fetch).toHaveBeenCalledExactlyOnceWith({ message: MESSAGE_ID, force: true });
    expect(ctx.interaction.deferReply.mock.invocationCallOrder[0]).toBeLessThan(
      ctx.channel.messages.fetch.mock.invocationCallOrder[0]
    );
    expect(ctx.channel.send).toHaveBeenCalledExactlyOnceWith({
      content: "Hello!",
      reply: { messageReference: MESSAGE_ID, failIfNotExists: true },
      allowedMentions: { parse: ["users", "roles", "everyone"], repliedUser: false },
    });
    expect(ctx.targetMessage.edit).not.toHaveBeenCalled();
    expect(ctx.interaction.editReply).toHaveBeenCalledExactlyOnceWith({ content: `✅ Sent to <#${CHANNEL_ID}>.` });
    expect(ctx.interaction.reply).not.toHaveBeenCalled();
  });

  it.each([
    [false, false], [true, false], [false, true], [true, true],
  ])("sets reply-author ping=%s and silent=%s independently", async (ping, silent) => {
    const ctx = setup();
    const content = "Hello <@345678901234567890>!";
    await ctx.runSlash("say", { ...values, message: content, ping, silent });
    expect(ctx.channel.send).toHaveBeenCalledExactlyOnceWith({
      content,
      reply: { messageReference: MESSAGE_ID, failIfNotExists: true },
      allowedMentions: { parse: ["users", "roles", "everyone"], repliedUser: ping },
      ...(silent ? { flags: MessageFlags.SuppressNotifications } : {}),
    });
  });

  it("preserves configured content-mention restrictions while enabling the reply-author ping", async () => {
    const ctx = setup();
    ctx.interaction.client.options = { allowedMentions: { parse: [], users: ["human1"], repliedUser: false } };
    await ctx.runSlash("say", { ...values, message: "Hello <@human1> @everyone", ping: true });
    expect(ctx.channel.send).toHaveBeenCalledExactlyOnceWith({
      content: "Hello <@human1> @everyone",
      reply: { messageReference: MESSAGE_ID, failIfNotExists: true },
      allowedMentions: { parse: [], users: ["human1"], repliedUser: true },
    });
    expect(ctx.interaction.client.options.allowedMentions).toEqual({
      parse: [], users: ["human1"], repliedUser: false,
    });
  });

  it("can send silently without a reply target", async () => {
    const ctx = setup();
    await ctx.runSlash("say", { channel_id: CHANNEL_ID, message: "Quiet announcement", silent: true });
    expect(ctx.channel.send).toHaveBeenCalledExactlyOnceWith({
      content: "Quiet announcement", flags: MessageFlags.SuppressNotifications,
    });
    expect(ctx.channel.messages.fetch).not.toHaveBeenCalled();
    expect(ctx.interaction.editReply).toHaveBeenCalledExactlyOnceWith({ content: `✅ Sent to <#${CHANNEL_ID}>.` });
  });

  it("keeps ordinary sends unchanged when notification options are disabled", async () => {
    const ctx = setup();
    await ctx.runSlash("say", { channel_id: CHANNEL_ID, message: "Hello!", ping: false, silent: false });
    expect(ctx.channel.send).toHaveBeenCalledExactlyOnceWith("Hello!");
    expect(ctx.channel.messages.fetch).not.toHaveBeenCalled();
  });

  it.each(["not-an-id", "1234567890123456", "123456789012345678901"])(
    "rejects malformed reply target %s before deferring or fetching", async (replyTo) => {
      const ctx = setup();
      await ctx.runSlash("say", { ...values, reply_to: replyTo });
      expect(ctx.interaction.reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        flags: MessageFlags.Ephemeral, content: expect.stringMatching(/message.*id/i),
      }));
      expect(ctx.interaction.deferReply).not.toHaveBeenCalled();
      expect(ctx.guild.channels.fetch).not.toHaveBeenCalled();
      expect(ctx.channel.messages.fetch).not.toHaveBeenCalled();
      expect(ctx.channel.send).not.toHaveBeenCalled();
    }
  );

  it.each(["unknown-message", "wrong-channel", "inaccessible-message", "missing-message"])(
    "refuses a %s reply target without sending a standalone message", async (kind) => {
      const ctx = setup();
      if (kind === "missing-message") ctx.channel.messages.fetch.mockResolvedValue(null);
      else ctx.channel.messages.fetch.mockRejectedValue(new Error(kind));
      await ctx.runSlash("say", values);
      expect(ctx.channel.messages.fetch).toHaveBeenCalledExactlyOnceWith({ message: MESSAGE_ID, force: true });
      expect(ctx.channel.send).not.toHaveBeenCalled();
      expect(ctx.interaction.editReply).toHaveBeenCalledExactlyOnceWith({
        content: "I couldn't find that message in the selected channel or thread. Nothing was sent.",
      });
      expect(ctx.interaction.reply).not.toHaveBeenCalled();
    }
  );

  it("requires read-history permission before fetching or replying", async () => {
    const ctx = setup();
    ctx.channel.permissionsFor.mockReturnValue(new PermissionsBitField([
      PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages,
    ]));
    await ctx.runSlash("say", values);
    expect(ctx.channel.messages.fetch).not.toHaveBeenCalled();
    expect(ctx.channel.send).not.toHaveBeenCalled();
    expect(ctx.interaction.editReply).toHaveBeenCalledExactlyOnceWith({
      content: expect.stringMatching(/read.*message history/i),
    });
    expect(ctx.interaction.reply).not.toHaveBeenCalled();
  });

  it("rejects a system message as the reply target", async () => {
    const ctx = setup();
    ctx.targetMessage.system = true;
    await ctx.runSlash("say", values);
    expect(ctx.channel.send).not.toHaveBeenCalled();
    expect(ctx.interaction.editReply).toHaveBeenCalledExactlyOnceWith({
      content: "I can't reply to a system message. Nothing was sent.",
    });
  });

  it("does not fall back to a standalone post if the target disappears while sending", async () => {
    const ctx = setup();
    ctx.channel.send.mockRejectedValue(new Error("Unknown message"));
    await ctx.runSlash("say", values);
    expect(ctx.channel.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      reply: { messageReference: MESSAGE_ID, failIfNotExists: true },
    }));
    expect(ctx.interaction.editReply).toHaveBeenCalledExactlyOnceWith({
      content: "I couldn't send the reply. Check that the message still exists in the selected channel or thread, that I have access, and that the thread isn't locked or archived.",
    });
    expect(ctx.interaction.reply).not.toHaveBeenCalled();
  });
});

describe("private slash say attachments", () => {
  const first = { url: "https://cdn.discordapp.com/attachments/example/first.png", name: "first.png" };
  const second = { url: "https://cdn.discordapp.com/attachments/example/second.txt", name: "second.txt" };
  const values = { channel_id: CHANNEL_ID, message: "Files attached" };

  it.each([
    ["first file", { file: first }, [first]],
    ["both files", { file: first, file_2: second }, [first, second]],
    ["second slot alone", { file_2: second }, [second]],
  ])("posts %s with the message and preserves file order", async (_, options, attachments) => {
    const ctx = setup();
    await ctx.runSlash("say", { ...values, ...options });
    expect(ctx.channel.send).toHaveBeenCalledExactlyOnceWith({
      content: values.message,
      files: attachments.map((file) => ({ attachment: file.url, name: file.name })),
    });
    expect(ctx.channel.messages.fetch).not.toHaveBeenCalled();
    expect(ctx.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(ctx.interaction.editReply).toHaveBeenCalledExactlyOnceWith({ content: `✅ Sent to <#${CHANNEL_ID}>.` });
    expect(ctx.interaction.reply).not.toHaveBeenCalled();
  });

  it("combines two attachments with a silent reply and its author ping", async () => {
    const ctx = setup({ thread: true });
    await ctx.runSlash("say", {
      ...values, file: first, file_2: second, reply_to: MESSAGE_ID, ping: true, silent: true,
    });
    expect(ctx.channel.send).toHaveBeenCalledExactlyOnceWith({
      content: values.message,
      files: [first, second].map((file) => ({ attachment: file.url, name: file.name })),
      reply: { messageReference: MESSAGE_ID, failIfNotExists: true },
      allowedMentions: { parse: ["users", "roles", "everyone"], repliedUser: true },
      flags: MessageFlags.SuppressNotifications,
    });
  });

  it("requires attachment permission before fetching a reply target or sending", async () => {
    const ctx = setup();
    ctx.channel.permissionsFor.mockReturnValue(new PermissionsBitField([
      PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory,
    ]));
    await ctx.runSlash("say", { ...values, file: first, reply_to: MESSAGE_ID });
    expect(ctx.channel.messages.fetch).not.toHaveBeenCalled();
    expect(ctx.channel.send).not.toHaveBeenCalled();
    expect(ctx.interaction.editReply).toHaveBeenCalledExactlyOnceWith({
      content: "I need permission to attach files in that channel or thread.",
    });
    expect(ctx.interaction.reply).not.toHaveBeenCalled();
  });

  it("does not retry without files if an attachment upload fails", async () => {
    const ctx = setup();
    ctx.channel.send.mockRejectedValue(new Error("Upload failed"));
    await ctx.runSlash("say", { ...values, file: first, file_2: second });
    expect(ctx.channel.send).toHaveBeenCalledExactlyOnceWith({
      content: values.message,
      files: [first, second].map((file) => ({ attachment: file.url, name: file.name })),
    });
    expect(ctx.interaction.editReply).toHaveBeenCalledExactlyOnceWith({
      content: "I couldn't send the message with its attachments. Check the files, Discord's upload limits, my access, and whether the thread is locked or archived.",
    });
    expect(ctx.interaction.reply).not.toHaveBeenCalled();
  });

  it.each([{ code: 40005 }, { code: 50045 }, { status: 413 }])(
    "reports attachment size rejection %j without a fallback post", async (details) => {
      const ctx = setup();
      ctx.channel.send.mockRejectedValue(Object.assign(new Error("Upload limit exceeded"), details));
      await ctx.runSlash("say", { ...values, file: first, reply_to: MESSAGE_ID });
      expect(ctx.channel.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        files: [{ attachment: first.url, name: first.name }],
        reply: { messageReference: MESSAGE_ID, failIfNotExists: true },
      }));
      expect(ctx.interaction.editReply).toHaveBeenCalledExactlyOnceWith({
        content: "The attachments exceed Discord's upload limit. Please use smaller files and try again.",
      });
      expect(ctx.interaction.reply).not.toHaveBeenCalled();
    }
  );

  it("checks authorization before reading attachments or doing destination I/O", async () => {
    const ctx = setup();
    isAdminOrPrivileged.mockReturnValue(false);
    await ctx.runSlash("say", { ...values, file: first, file_2: second });
    expect(ctx.interaction.options.getAttachment).not.toHaveBeenCalled();
    expect(ctx.guild.channels.fetch).not.toHaveBeenCalled();
    expect(ctx.channel.send).not.toHaveBeenCalled();
    expect(ctx.interaction.deferReply).not.toHaveBeenCalled();
    expect(ctx.interaction.reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
  });
});

describe("edit command", () => {
  it.each(REFERENCES)("edits a bot-authored message using %s", async (reference) => {
    const ctx = setup();
    const content = "**Updated!**\n\n  Keep this indentation\n<@123456789012345679>";
    // Editing a message needs history access, rather than permission to send a new one.
    ctx.channel.permissionsFor.mockReturnValue(new PermissionsBitField([
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.ReadMessageHistory,
    ]));

    await ctx.runBang("edit", `${reference} ${MESSAGE_ID} ${content}`);

    expect(ctx.channel.messages.fetch).toHaveBeenCalledExactlyOnceWith(MESSAGE_ID);
    expect(ctx.targetMessage.edit).toHaveBeenCalledExactlyOnceWith({ content });
    expect(ctx.channel.send).not.toHaveBeenCalled();
    expect(ctx.message.reply).toHaveBeenCalledExactlyOnceWith(
      `✅ Edited message ${MESSAGE_ID} in <#${CHANNEL_ID}>.`
    );
  });

  it("edits a message in a thread", async () => {
    const ctx = setup({ thread: true });
    await ctx.runBang("edit", `${CHANNEL_ID} ${MESSAGE_ID} Updated thread message`);
    expect(ctx.targetMessage.edit).toHaveBeenCalledWith({ content: "Updated thread message" });
  });

  it.each([undefined, "", CHANNEL_ID, `${CHANNEL_ID} ${MESSAGE_ID}`,
    `${CHANNEL_ID} not-an-id replacement`, `not-a-channel ${MESSAGE_ID} replacement`,
    `${CHANNEL_ID} ${MESSAGE_ID}\n  `])("rejects incomplete or invalid input %j", async (rest) => {
    const ctx = setup();
    await ctx.runBang("edit", rest);
    expect(ctx.message.reply).toHaveBeenCalledWith(expect.stringMatching(/usage/i));
    expect(ctx.guild.channels.fetch).not.toHaveBeenCalled();
    expect(ctx.targetMessage.edit).not.toHaveBeenCalled();
  });

  it.each(["ordinary-user", "dm"])("ignores a bang edit from %s", async (kind) => {
    const ctx = setup();
    if (kind === "ordinary-user") isAdminOrPrivileged.mockReturnValue(false);
    if (kind === "dm") ctx.message.guild = null;
    await ctx.runBang("edit", `${CHANNEL_ID} ${MESSAGE_ID} replacement`);
    expect(ctx.guild.channels.fetch).not.toHaveBeenCalled();
    expect(ctx.targetMessage.edit).not.toHaveBeenCalled();
    expect(ctx.message.reply).not.toHaveBeenCalled();
  });

  it.each(["user", "other-bot", "webhook"])("refuses to edit a message owned by %s", async (kind) => {
    const ctx = setup();
    if (kind === "user") ctx.targetMessage.author.id = "human1";
    if (kind === "other-bot") ctx.targetMessage.author.id = "bot2";
    if (kind === "webhook") ctx.targetMessage.webhookId = "webhook1";
    await ctx.runBang("edit", `${CHANNEL_ID} ${MESSAGE_ID} replacement`);
    expect(ctx.targetMessage.edit).not.toHaveBeenCalled();
    expect(ctx.message.reply).toHaveBeenCalledTimes(1);
  });

  it.each(["other-server", "unsendable", "missing"])("refuses a %s destination", async (kind) => {
    const ctx = setup();
    if (kind === "other-server") ctx.channel.guildId = "g2";
    if (kind === "unsendable") ctx.channel.isSendable = () => false;
    if (kind === "missing") ctx.channels.clear();
    await ctx.runBang("edit", `${CHANNEL_ID} ${MESSAGE_ID} replacement`);
    expect(ctx.channel.messages.fetch).not.toHaveBeenCalled();
    expect(ctx.targetMessage.edit).not.toHaveBeenCalled();
    expect(ctx.message.reply).toHaveBeenCalledTimes(1);
  });

  it.each([
    [PermissionFlagsBits.ViewChannel],
    [PermissionFlagsBits.ReadMessageHistory],
    null,
  ])("requires both view and history permissions (%s)", async (flags) => {
    const ctx = setup();
    ctx.channel.permissionsFor.mockReturnValue(flags ? new PermissionsBitField(flags) : null);
    await ctx.runBang("edit", `${CHANNEL_ID} ${MESSAGE_ID} replacement`);
    expect(ctx.channel.messages.fetch).not.toHaveBeenCalled();
    expect(ctx.targetMessage.edit).not.toHaveBeenCalled();
    expect(ctx.message.reply).toHaveBeenCalledTimes(1);
  });

  it.each(["channel-fetch", "message-fetch", "missing-message", "edit"])("reports %s failure", async (failure) => {
    const ctx = setup();
    if (failure === "channel-fetch") ctx.guild.channels.fetch.mockRejectedValue(new Error("Missing access"));
    if (failure === "message-fetch") ctx.channel.messages.fetch.mockRejectedValue(new Error("Unknown message"));
    if (failure === "missing-message") ctx.channel.messages.fetch.mockResolvedValue(null);
    if (failure === "edit") ctx.targetMessage.edit.mockRejectedValue(new Error("Edit failed"));
    await ctx.runBang("edit", `${CHANNEL_ID} ${MESSAGE_ID} replacement`);
    expect(ctx.message.reply).toHaveBeenCalledExactlyOnceWith(expect.not.stringContaining("✅"));
    expect(ctx.channel.send).not.toHaveBeenCalled();
  });

  it("accepts 2,000 characters and rejects longer replacements before fetching", async () => {
    const ctx = setup();
    await ctx.runBang("edit", `${CHANNEL_ID} ${MESSAGE_ID} ${"a".repeat(2000)}`);
    expect(ctx.targetMessage.edit).toHaveBeenCalledWith({ content: "a".repeat(2000) });
    vi.clearAllMocks();
    await ctx.runBang("edit", `${CHANNEL_ID} ${MESSAGE_ID} ${"a".repeat(2001)}`);
    expect(ctx.guild.channels.fetch).not.toHaveBeenCalled();
    expect(ctx.targetMessage.edit).not.toHaveBeenCalled();
    expect(ctx.message.reply).toHaveBeenCalledTimes(1);
  });
});

describe("private slash edit", () => {
  it.each(REFERENCES)("defers privately before editing through %s", async (reference) => {
    const ctx = setup();
    await ctx.runSlash("edit", { channel_id: reference, message_id: MESSAGE_ID, message: "**Updated**\n  text" });
    expect(ctx.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(ctx.interaction.deferReply.mock.invocationCallOrder[0]).toBeLessThan(ctx.guild.channels.fetch.mock.invocationCallOrder[0]);
    expect(ctx.targetMessage.edit).toHaveBeenCalledExactlyOnceWith({ content: "**Updated**\n  text" });
    expect(ctx.interaction.editReply).toHaveBeenCalledExactlyOnceWith({
      content: `✅ Edited message ${MESSAGE_ID} in <#${CHANNEL_ID}>.`,
    });
    expect(ctx.interaction.reply).not.toHaveBeenCalled();
  });

  it.each(["ordinary-user", "dm", "missing-channel", "invalid-channel", "invalid-message", "empty-text"])(
    "rejects %s privately before doing I/O", async (kind) => {
      const ctx = setup();
      const values = { channel_id: CHANNEL_ID, message_id: MESSAGE_ID, message: "replacement" };
      if (kind === "ordinary-user") isAdminOrPrivileged.mockReturnValue(false);
      if (kind === "dm") ctx.interaction.guild = null;
      if (kind === "missing-channel") delete values.channel_id;
      if (kind === "invalid-channel") values.channel_id = "not-a-reference";
      if (kind === "invalid-message") values.message_id = "not-an-id";
      if (kind === "empty-text") values.message = " \n ";
      await ctx.runSlash("edit", values);
      expect(ctx.interaction.reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
      expect(ctx.interaction.deferReply).not.toHaveBeenCalled();
      expect(ctx.guild.channels.fetch).not.toHaveBeenCalled();
      expect(ctx.targetMessage.edit).not.toHaveBeenCalled();
    }
  );

  it.each(["other-author", "fetch", "edit", "ambiguous-name"])("reports %s errors only through the private response", async (kind) => {
    const ctx = setup();
    let reference = CHANNEL_ID;
    if (kind === "other-author") ctx.targetMessage.author.id = "human1";
    if (kind === "fetch") ctx.channel.messages.fetch.mockRejectedValue(new Error("Unknown message"));
    if (kind === "edit") ctx.targetMessage.edit.mockRejectedValue(new Error("Cannot edit"));
    if (kind === "ambiguous-name") {
      reference = "#general_chat";
      ctx.channels.set("345678901234567890", { ...ctx.channel, id: "345678901234567890" });
    }
    await ctx.runSlash("edit", { channel_id: reference, message_id: MESSAGE_ID, message: "replacement" });
    expect(ctx.interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(ctx.interaction.editReply).toHaveBeenCalledExactlyOnceWith({ content: expect.not.stringContaining("✅") });
    expect(ctx.interaction.reply).not.toHaveBeenCalled();
    expect(ctx.channel.send).not.toHaveBeenCalled();
    expect(ctx.message.reply).not.toHaveBeenCalled();
  });
});
