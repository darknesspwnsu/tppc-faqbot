import { ActionRowBuilder, MessageFlags, ModalBuilder, TextInputBuilder, TextInputStyle } from "discord.js";
import { isAdminOrPrivileged } from "../auth.js";
import { INFO_NAV, LB_NAV, resolveView } from "./leaderboard_buttons.js";
import { logger } from "./logger.js";
import { privateReply } from "./rewards_interactions.js";

const LIFETIME_MS = 5 * 60_000;
const COOLDOWN_MS = 2_000;
const TAB_DEFER_MS = 750;

// Only strip rows belonging entirely to these commands. Leave other controls
// (including link buttons) alone.
function shortcutRows(message) {
  return message?.components?.length && message.components.every(row =>
    row.components?.every(button => /^(?:lb_nav|info_nav|lb_retry|rpginfo_retry):/.test(button.customId ?? button.custom_id))
  );
}

function scheduleRemoval(message, webhook) {
  if (!shortcutRows(message) || !Number.isFinite(message.createdTimestamp)) return;
  const delay = Math.max(0, message.createdTimestamp + LIFETIME_MS - Date.now());
  setTimeout(async () => {
    if (!shortcutRows(message)) return;
    try {
      if (webhook) await webhook.editMessage(message.id, { components: [] });
      else await message.edit({ components: [] });
    } catch (error) {
      // A deleted message needs no cleanup. Expiry is also enforced on click.
      if (error.code !== 10008) logger.warn("leaderboard.buttons.cleanup", { messageId: message.id, code: error.code });
    }
  }, delay).unref?.();
}

// Reserve synchronously, before the first Discord or storage request, so two
// simultaneous clicks can't both post. Deadlines are in insertion order.
function reserveClick(cooldowns, interaction) {
  if (isAdminOrPrivileged(interaction)) return 0;
  const now = Date.now();
  for (const [key, deadline] of cooldowns) {
    if (deadline > now) break;
    cooldowns.delete(key);
  }
  const key = `${interaction.channelId}:${interaction.user.id}`;
  if (cooldowns.has(key)) return Math.ceil((cooldowns.get(key) - now) / 1000);
  cooldowns.set(key, now + COOLDOWN_MS);
  return 0;
}

function eligibilityModal(customId, label) {
  const field = new TextInputBuilder().setStyle(TextInputStyle.Short)
    .setCustomId("query").setLabel("Pokémon name or form").setMaxLength(128).setRequired(true);
  return new ModalBuilder().setCustomId(customId).setTitle(label)
    .addComponents(new ActionRowBuilder().addComponents(field));
}

function eligibilityArgs(fields) {
  const value = fields.getTextInputValue("query").trim();
  if (!value || value.length > 128 || /["\r\n]/.test(value)) {
    return { error: "Enter a name on one line without quotation marks." };
  }
  return { args: `eligible ${value}` };
}

function channelAllowed(interaction) {
  const allowed = (process.env.ALLOWED_CHANNEL_IDS || "").split(",").map(s => s.trim()).filter(Boolean);
  return interaction.guildId && (!allowed.length || allowed.includes(interaction.channelId));
}

async function openView(interaction, run) {
  const view = resolveView(interaction.customId);
  const reject = text => privateReply(interaction, text);
  if (!view) return reject("This shortcut is unavailable. Run the command again.");
  if (view.ownerId !== interaction.user?.id) {
    return reject("Only the person who ran the command can change this panel. Run the same command to open your own.");
  }

  const form = view.action === "find";
  if (form && interaction.isButton?.()) {
    return interaction.showModal(eligibilityModal(interaction.customId, view.label));
  }
  if (form ? !interaction.isModalSubmit?.() : !interaction.isButton?.()) {
    return reject("This shortcut is unavailable. Run the command again.");
  }
  let args = "";
  if (form) {
    try {
      const result = eligibilityArgs(interaction.fields);
      if (result.error) return reject(result.error);
      args = result.args;
    } catch {
      return reject("This form is out of date. Open the shortcut again.");
    }
  }

  return run([view.base, args].filter(Boolean).join(" "), view);
}

function commandMessage(interaction, content, reply) {
  return {
    content, reply,
    guild: interaction.guild, guildId: interaction.guildId,
    channel: interaction.channel, channelId: interaction.channelId,
    author: interaction.user, member: interaction.member, memberPermissions: interaction.memberPermissions,
    client: interaction.client,
  };
}

async function switchTab(interaction, dispatchMessage, content, view) {
  const replies = [];
  const message = commandMessage(interaction, content, async payload => { replies.push(payload); });
  message.challengePage = view.page || 1;
  // Most tabs can acknowledge the click and replace the card in one request.
  // Start the fallback only after access checks, leaving time for Discord to
  // acknowledge a slow RPG lookup before the interaction expires.
  let timer;
  let deferral;
  const result = await dispatchMessage(message, {
    skipMessageHooks: true,
    beforeExecute: () => {
      timer = setTimeout(() => {
        deferral = interaction.deferUpdate().catch(error => {
          logger.warn("leaderboard.tab.defer_failed", { messageId: interaction.message.id, code: error.code });
        });
      }, TAB_DEFER_MS);
    },
  }).finally(() => clearTimeout(timer));

  const [payload] = replies;
  if (!timer) return privateReply(interaction, payload || "This command is unavailable here.");
  if (deferral) {
    await deferral;
    if (!interaction.deferred) return;
  }

  // After deferUpdate, editReply targets the public card. Send errors and
  // personal spelling suggestions separately so the last good view stays put.
  const notify = response => !deferral ? privateReply(interaction, response) : interaction.followUp({
    ...(typeof response === "string" ? { content: response } : response),
    flags: MessageFlags.Ephemeral, allowedMentions: { parse: [], repliedUser: false },
  });
  if (!result.ok || replies.length !== 1 || !payload?.embeds?.length) {
    return notify(typeof payload === "string" || payload?.content ? payload : "Unable to load this view right now.");
  }
  if (Date.now() >= interaction.message.createdTimestamp + LIFETIME_MS) {
    return notify("These buttons have expired. Run the command again for a fresh set.");
  }
  try {
    const update = {
      ...payload, content: null, attachments: [], allowedMentions: { parse: [], repliedUser: false },
    };
    return await (deferral ? interaction.editReply(update) : interaction.update(update));
  } catch (error) {
    logger.warn("leaderboard.tab.edit_failed", { messageId: interaction.message.id, code: error.code });
    return notify("This card could not be updated. Run the command again.");
  }
}

async function dispatchCorrection(interaction, dispatchMessage, content) {
  let answered = false;
  let send = payload => privateReply(interaction, payload);
  const message = commandMessage(interaction, content, async payload => {
    const reply = await send(payload);
    answered = true;
    scheduleRemoval(reply, interaction.webhook);
    return reply;
  });
  // Only start a public reply after the command's access checks. Keep
  // corrections on older private responses visible to their original reader.
  const result = await dispatchMessage(message, {
    skipMessageHooks: true,
    beforeExecute: async () => {
      if (interaction.message?.flags?.has(MessageFlags.Ephemeral)) return;
      send = payload => {
        const response = typeof payload === "string" ? { content: payload } : payload;
        const options = { ...response, allowedMentions: { parse: [], repliedUser: false } };
        return interaction.followUp(options);
      };
    },
  });
  if (!answered) {
    await message.reply(result.reason === "handler_error" ? "Unable to load this view right now." : "This command is unavailable here.");
  }
}

export function registerLeaderboardButtons(register, dispatchMessage, retries = {}) {
  const cooldowns = new Map();
  const switching = new Set();
  // Card edits keep the original cleanup deadline. Correction follow-ups
  // schedule their own cleanup through the interaction webhook.
  register.listener?.(({ message }) => {
    if (message.author?.bot && message.author.id === message.client?.user?.id && !message.webhookId) {
      scheduleRemoval(message);
    }
  });

  const handler = retry => async ({ interaction }) => {
    if (!channelAllowed(interaction)) return privateReply(interaction, "Use this command in a bot-enabled channel.");

    // Discord sends the source message with both a click and its modal submit.
    // Its creation time survives edits, missed cleanup and bot restarts.
    const created = interaction.message?.createdTimestamp;
    if (!Number.isFinite(created) || Date.now() >= created + LIFETIME_MS) {
      if (shortcutRows(interaction.message) && interaction.isButton?.()) {
        await interaction.update({ components: [] }).catch(() => {});
      }
      return privateReply(interaction, "These buttons have expired. Run the command again for a fresh set.");
    }

    const run = async (content, view) => {
      const messageId = interaction.message.id;
      if (!retry && switching.has(messageId)) {
        return privateReply(interaction, "This card is already updating. Try again in a moment.");
      }
      const seconds = reserveClick(cooldowns, interaction);
      if (seconds) return privateReply(interaction, `Please wait ${seconds}s before using another leaderboard or info button.`);
      if (retry) {
        const rerun = await retry(interaction);
        if (!rerun?.cmd) return;
        return dispatchCorrection(interaction, dispatchMessage, `${rerun.cmd} ${rerun.rest}`);
      }
      switching.add(messageId);
      try {
        return await switchTab(interaction, dispatchMessage, content, view);
      } finally {
        switching.delete(messageId);
      }
    };
    // Opening a form doesn't post anything. Its submission uses the same guard.
    return retry ? run() : openView(interaction, run);
  };
  register.component(LB_NAV, handler());
  register.component(INFO_NAV, handler());
  for (const [prefix, retry] of Object.entries(retries)) register.component(prefix, handler(retry));
}
