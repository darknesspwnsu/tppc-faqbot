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
    client,
    user: { id: "privileged-user" },
    options: { getString: vi.fn() },
    reply: vi.fn(async () => ({})),
    deferReply: vi.fn(async () => ({})),
    editReply: vi.fn(async () => ({})),
  };
  return {
    bang, slash, message, interaction, channel, channels, targetMessage, guild,
    runBang: (name, rest) => bang[`!${name}`].handler({ message, rest }),
    runSlash: (name, values) => {
      interaction.options.getString.mockImplementation((key) => values[key] ?? null);
      return slash[name].handler({ interaction });
    },
  };
}

describe("message destination references", () => {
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
      expect(option.required).toBe(true);
      expect(option.min_length ?? 1).toBeLessThanOrEqual("#general_chat".length);
      expect(option.max_length ?? 6000).toBeGreaterThanOrEqual(`<#${CHANNEL_ID}>`.length);
    }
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

  it.each(["ordinary-user", "dm", "invalid-channel", "invalid-message", "empty-text"])(
    "rejects %s privately before doing I/O", async (kind) => {
      const ctx = setup();
      const values = { channel_id: CHANNEL_ID, message_id: MESSAGE_ID, message: "replacement" };
      if (kind === "ordinary-user") isAdminOrPrivileged.mockReturnValue(false);
      if (kind === "dm") ctx.interaction.guild = null;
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
