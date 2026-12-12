// toybox.js

import fs from "fs/promises";
import path from "path";
import { ApplicationCommandOptionType, MessageFlags, PermissionFlagsBits } from "discord.js";
import { isAdminOrPrivileged } from "./auth.js";
import { logger } from "./shared/logger.js";

const M8BALL_CONFIG_PATH = path.resolve("configs", "m8ball_config.json");
const M8BALL_COOLDOWN_MS = 15_000;
const CHANNEL_REFERENCE_PATTERN = /^(?:\d{17,20}|<#\d{17,20}>|#[^\s#<>]{1,100})$/;
let m8ballConfigCache = null;

/* ------------------------------- small helpers ------------------------------ */

function targetUser(message) {
  return message.mentions?.users?.first?.() ?? null;
}

function mention(id) {
  return `<@${id}>`;
}

function norm(s) {
  return String(s ?? "").trim();
}

function lc(s) {
  return String(s ?? "").toLowerCase();
}

async function loadM8BallConfig() {
  if (m8ballConfigCache) return m8ballConfigCache;

  try {
    const raw = await fs.readFile(M8BALL_CONFIG_PATH, "utf8");
    const parsed = JSON.parse(raw);
    const responses = Array.isArray(parsed?.responses) ? parsed.responses : [];
    m8ballConfigCache = { responses };
  } catch (err) {
    logger.warn("toybox.m8ball.config_failed", { error: logger.serializeError(err) });
    m8ballConfigCache = { responses: [] };
  }

  return m8ballConfigCache;
}

async function buildM8BallReply(entry) {
  const content = `🎱 ${entry.text}`;
  if (!entry.file) return { content };

  const filePath = path.resolve(process.cwd(), entry.file);
  try {
    await fs.access(filePath);
    return {
      content,
      files: [
        {
          attachment: filePath,
          name: path.basename(filePath),
        },
      ],
    };
  } catch (err) {
    logger.warn("toybox.m8ball.asset_missing", {
      file: entry.file,
      error: logger.serializeError(err),
    });
    return { content };
  }
}

async function resolveToyboxChannel({ guild }, reference, reply, command) {
  let channel;
  let matches;
  try {
    const id = reference.match(/^(?:<#(\d{17,20})>|(\d{17,20}))$/);
    if (id) {
      // The guild manager also fetches threads and rejects other servers' channels.
      channel = await guild.channels.fetch(id[1] ?? id[2]);
    } else {
      const channels = await guild.channels.fetch();
      matches = [...channels.values()].filter((entry) =>
        entry?.name === reference.slice(1) && entry.guildId === guild.id && entry.isSendable()
      );
      channel = matches[0];
    }
  } catch (err) {
    logger.warn(`toybox.${command}.channel_fetch_failed`, {
      guildId: guild.id,
      channel: reference,
      error: logger.serializeError(err),
    });
  }

  if (matches?.length > 1) {
    await reply(`Multiple channels are named ${reference}. Use a channel mention or ID.`);
    return null;
  }
  if (!channel || channel.guildId !== guild.id || !channel.isSendable()) {
    await reply("I couldn't find a messageable channel or thread with that ID or name in this server.");
    return null;
  }
  return channel;
}

async function sendSay(context, reference, content, reply, {
  replyTo = null, ping = false, silent = false, files = [],
} = {}) {
  if (content.length > 2000) {
    await reply("The message must be 2,000 characters or fewer.");
    return;
  }

  const channel = await resolveToyboxChannel(context, reference, reply, "say");
  if (!channel) return;

  const permissions = channel.permissionsFor(context.client.user);
  const sendPermission = channel.isThread()
    ? PermissionFlagsBits.SendMessagesInThreads
    : PermissionFlagsBits.SendMessages;
  if (!permissions?.has([PermissionFlagsBits.ViewChannel, sendPermission])) {
    await reply("I need permission to view and send messages in that channel or thread.");
    return;
  }

  if (files.length && !permissions.has(PermissionFlagsBits.AttachFiles)) {
    await reply("I need permission to attach files in that channel or thread.");
    return;
  }

  if (replyTo) {
    if (!permissions.has(PermissionFlagsBits.ReadMessageHistory)) {
      await reply("I need permission to read message history in that channel or thread to reply to a message.");
      return;
    }

    let target;
    try {
      target = await channel.messages.fetch({ message: replyTo, force: true });
    } catch (err) {
      logger.warn("toybox.say.message_fetch_failed", {
        guildId: context.guild.id,
        channelId: channel.id,
        messageId: replyTo,
        error: logger.serializeError(err),
      });
    }
    if (!target) {
      await reply("I couldn't find that message in the selected channel or thread. Nothing was sent.");
      return;
    }
    if (target.system) {
      await reply("I can't reply to a system message. Nothing was sent.");
      return;
    }
  }

  const payload = { content };
  if (replyTo) {
    // Keep the reply mandatory if its target disappears after the lookup.
    payload.reply = { messageReference: replyTo, failIfNotExists: true };
    payload.allowedMentions = {
      ...(context.client.options?.allowedMentions ?? { parse: ["users", "roles", "everyone"] }),
      repliedUser: ping,
    };
  }
  if (silent) payload.flags = MessageFlags.SuppressNotifications;
  if (files.length) {
    payload.files = files.map((file) => ({ attachment: file.url, name: file.name }));
  }

  try {
    await channel.send(replyTo || silent || files.length ? payload : content);
  } catch (err) {
    logger.warn("toybox.say.send_failed", {
      guildId: context.guild.id,
      channelId: channel.id,
      error: logger.serializeError(err),
    });
    if (files.length && ([40005, 50045].includes(err.code) || err.status === 413)) {
      await reply("The attachments exceed Discord's upload limit. Please use smaller files and try again.");
      return;
    }
    await reply(replyTo
      ? "I couldn't send the reply. Check that the message still exists in the selected channel or thread, that I have access, and that the thread isn't locked or archived."
      : files.length
        ? "I couldn't send the message with its attachments. Check the files, Discord's upload limits, my access, and whether the thread is locked or archived."
        : "I couldn't send the message. Check my access and whether the thread is locked or archived.");
    return;
  }

  await reply(`✅ Sent to <#${channel.id}>.`);
}

async function editToyboxMessage(context, reference, messageId, content, reply) {
  if (content.length > 2000) {
    await reply("The message must be 2,000 characters or fewer.");
    return;
  }

  const channel = await resolveToyboxChannel(context, reference, reply, "edit");
  if (!channel) return;

  const permissions = channel.permissionsFor(context.client.user);
  if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) {
    await reply("I need permission to view that channel or thread and read its message history.");
    return;
  }

  let target;
  try {
    target = await channel.messages.fetch(messageId);
  } catch (err) {
    logger.warn("toybox.edit.message_fetch_failed", {
      guildId: context.guild.id,
      channelId: channel.id,
      messageId,
      error: logger.serializeError(err),
    });
  }
  if (!target) {
    await reply("I couldn't find that message in the selected channel or thread.");
    return;
  }
  if (target.author?.id !== context.client.user.id || target.webhookId) {
    await reply("I can only edit messages sent by this bot.");
    return;
  }

  try {
    await target.edit({ content });
  } catch (err) {
    logger.warn("toybox.edit.message_edit_failed", {
      guildId: context.guild.id,
      channelId: channel.id,
      messageId,
      error: logger.serializeError(err),
    });
    await reply("I couldn't edit that message. Check my access and whether the thread is locked or archived.");
    return;
  }

  await reply(`✅ Edited message ${messageId} in <#${channel.id}>.`);
}

/* -------------------------------- registry -------------------------------- */

export function registerToybox(register) {
  const m8ballCooldowns = new Map();
  // ------------------------------- Say --------------------------------------
  register(
    "!say",
    async ({ message, rest }) => {
      if (!message.guild || !isAdminOrPrivileged(message)) return;

      const args = norm(rest).match(/^(\S+)\s+([\s\S]+)$/);
      if (!args || !CHANNEL_REFERENCE_PATTERN.test(args[1])) {
        await message.reply("Usage: `!say <channel/thread> <message>`");
        return;
      }

      const [, channelId, content] = args;
      await sendSay(message, channelId, content, (text) => message.reply(text));
    },
    "!say <channel/thread> <message> — post a message as the bot (admin/privileged)",
    { admin: true, adminCategory: "Fun", allowOutsideAllowedChannels: true }
  );

  register(
    "!edit",
    async ({ message, rest }) => {
      if (!message.guild || !isAdminOrPrivileged(message)) return;

      const args = norm(rest).match(/^(\S+)\s+(\d{17,20})\s+([\s\S]+)$/);
      if (!args || !CHANNEL_REFERENCE_PATTERN.test(args[1])) {
        await message.reply("Usage: `!edit <channel/thread> <message id> <message>`");
        return;
      }

      const [, reference, messageId, content] = args;
      await editToyboxMessage(message, reference, messageId, content, (text) => message.reply(text));
    },
    "!edit <channel/thread> <message id> <message> — edit a message sent by the bot (admin/privileged)",
    { admin: true, adminCategory: "Fun", allowOutsideAllowedChannels: true }
  );

  for (const command of ["say", "edit"]) {
    const isEdit = command === "edit";
    const channelOption = {
      type: ApplicationCommandOptionType.String,
      name: "channel_id",
      description: isEdit
        ? "Channel/thread ID, channel mention, or unique #channel name in this server"
        : "Channel/thread ID, mention, or unique #channel name (defaults to the current channel or thread)",
      required: isEdit,
      min_length: 1,
      max_length: 101,
    };
    register.slash(
      {
        name: command,
        description: isEdit
          ? "Edit a message sent by the bot (admin/privileged; private confirmation)"
          : "Post a message as the bot (admin/privileged; private confirmation)",
        dm_permission: false,
        options: [
          ...(isEdit ? [channelOption, {
            type: ApplicationCommandOptionType.String,
            name: "message_id",
            description: "ID of the bot's message to edit",
            required: true,
            min_length: 17,
            max_length: 20,
          }] : []),
          {
            type: ApplicationCommandOptionType.String,
            name: "message",
            description: isEdit ? "New message text" : "Message to post",
            required: true,
            min_length: 1,
            max_length: 2000,
          },
          ...(!isEdit ? [
            channelOption,
            {
              type: ApplicationCommandOptionType.String,
              name: "reply_to",
              description: "Message ID to reply to in the selected channel or thread",
              required: false,
              min_length: 17,
              max_length: 20,
            },
            {
              type: ApplicationCommandOptionType.Boolean,
              name: "ping",
              description: "Ping the author of the message being replied to (default: false)",
              required: false,
            },
            {
              type: ApplicationCommandOptionType.Boolean,
              name: "silent",
              description: "Suppress push and desktop notifications for the posted message (default: false)",
              required: false,
            },
            {
              type: ApplicationCommandOptionType.Attachment,
              name: "file",
              description: "First file to attach to the posted message",
              required: false,
            },
            {
              type: ApplicationCommandOptionType.Attachment,
              name: "file_2",
              description: "Second file to attach to the posted message",
              required: false,
            },
          ] : []),
        ],
      },
      async ({ interaction }) => {
        const replyPrivately = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });
        if (!interaction.guild) {
          await replyPrivately("This command can only be used in a server.");
          return;
        }
        if (!isAdminOrPrivileged(interaction)) {
          await replyPrivately("You must be an admin or privileged user to use this command.");
          return;
        }

        const reference = norm(interaction.options.getString("channel_id") ?? (isEdit ? null : interaction.channelId));
        const messageId = isEdit ? norm(interaction.options.getString("message_id")) : null;
        const content = interaction.options.getString("message") ?? "";
        const replyToValue = isEdit ? null : interaction.options.getString("reply_to") ?? null;
        const replyTo = replyToValue === null ? null : norm(replyToValue);
        if (!CHANNEL_REFERENCE_PATTERN.test(reference) || !content.trim() ||
            (isEdit && !/^\d{17,20}$/.test(messageId))) {
          await replyPrivately(isEdit
            ? "Usage: `/edit channel_id:<channel/thread> message_id:<message id> message:<message>`"
            : "Usage: `/say message:<message> [channel_id:<channel/thread>]`");
          return;
        }

        if (replyTo !== null && !/^\d{17,20}$/.test(replyTo)) {
          await replyPrivately("The reply message ID must be a valid 17–20 digit message ID from the selected channel or thread.");
          return;
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const reply = (text) => interaction.editReply({ content: text });
        if (isEdit) {
          await editToyboxMessage(interaction, reference, messageId, content, reply);
        } else {
          await sendSay(interaction, reference, content, reply, {
            replyTo,
            ping: interaction.options.getBoolean("ping") ?? false,
            silent: interaction.options.getBoolean("silent") ?? false,
            files: [interaction.options.getAttachment("file"), interaction.options.getAttachment("file_2")]
              .filter(Boolean),
          });
        }
      },
      { admin: true, adminCategory: "Fun" }
    );
  }

  register(
    "!clam",
    ({ message }) => message.channel.send("clam chowder?"),
    "!clam — serve up some clam chowder",
    { matchInitialWord: true }
  );

  // ------------------------------- Bang: rig --------------------------------
  register(
    "!rig",
    async ({ message }) => {
      const uid = message.mentions?.users?.first?.()?.id ?? message.author.id;
      await message.channel.send(`${mention(uid)} has now been blessed by rngesus.`);
    },
    "!rig — bless someone with RNG",
    { aliases: ["!bless"] }
  );

  // ------------------------------ Bang: curse -------------------------------
  register(
    "!curse",
    async ({ message }) => {
      const target = targetUser(message);

      if (!target) {
        await message.reply("You must curse someone else (mention a user).");
        return;
      }
      if (target.id === message.author.id) {
        await message.reply("You can't curse yourself. Why would you want to do that?");
        return;
      }

      await message.channel.send(`${mention(target.id)} is now cursed by rngesus.`);
    },
    "!curse @user — curse someone with anti-RNG"
  );

  // ------------------------------- Bang: slap -------------------------------
  register(
    "!slap",
    async ({ message }) => {
      const target = targetUser(message);
      if (!target) {
        await message.reply("Usage: `!slap @user`");
        return;
      }
      if (target.id === message.author.id) {
        await message.reply("You can't slap yourself. Try someone else.");
        return;
      }

      await message.channel.send(
        `_${mention(message.author.id)} slaps ${mention(target.id)} around a bit with a large trout._`
      );
    },
    "!slap @user — slaps someone around with a large trout"
  );

  // ------------------------------ Bang: m8ball ------------------------------
  const handleM8Ball = async ({ message, rest }) => {
    const question = norm(rest);
    if (!question) {
      await message.reply("Usage: `!m8ball <question>`");
      return;
    }

    const bypassCooldown = isAdminOrPrivileged(message);
    const userId = message.author?.id;
    const now = Date.now();
    if (!bypassCooldown && userId) {
      const last = m8ballCooldowns.get(userId) || 0;
      if (now - last < M8BALL_COOLDOWN_MS) {
        const remaining = Math.ceil((M8BALL_COOLDOWN_MS - (now - last)) / 1000);
        await message.reply(`⚠️ This command is on cooldown for another ${remaining}s!`);
        return;
      }
      m8ballCooldowns.set(userId, now);
    }

    const config = await loadM8BallConfig();
    const responses = config.responses;
    if (!responses.length) {
      await message.reply("❌ No m8ball responses are configured yet.");
      return;
    }

    const pick = responses[Math.floor(Math.random() * responses.length)];
    const payload = await buildM8BallReply(pick);
    await message.reply(payload);
  };

  register.expose({
    logicalId: "toybox.m8ball",
    name: "m8ball",
    handler: handleM8Ball,
    help: "!m8ball <question> — ask the magic 8-ball",
    opts: { aliases: ["8ball"] },
  });

  /* ---------------------------- Passive listeners --------------------------- */
  // Keep ONLY the intbkty boot reaction listener here.

  register.listener(async ({ message }) => {
    try {
      if (!message || message.author?.bot) return;

      const content = norm(message.content);
      if (!content) return;

      const lower = lc(content);

      if (lower.includes("intbkty")) {
        try {
          await message.react("👢");
        } catch {
          // ignore react failures
        }
      }
    } catch {
      // keep passive listener failures isolated
    }
  });
}
