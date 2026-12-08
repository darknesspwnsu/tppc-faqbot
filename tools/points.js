import { EmbedBuilder, MessageFlags, SlashCommandBuilder, escapeMarkdown } from "discord.js";
import { isAdminOrPrivileged } from "../auth.js";
import { logger } from "../shared/logger.js";
import { truncateText } from "../shared/text_utils.js";
import { assertRewardsAccess, assertShopMemberAccess, privateReply, RewardsAccessError } from "../shared/rewards_interactions.js";
import { PointsError, walletBalance, adjustPoints, setPoints, transferPoints, listPointAdjustments } from "./points_store.js";

const USER_ID = /^(?:<@!?(\d{1,32})>|(\d{1,32}))$/;
const MAX_AMOUNT = 1_000_000;
const MAX_REASON = 500;
const ACCENT = 0xf0ca67;
const displayAmount = value => Number(value).toLocaleString("en-US");

function userId(raw) {
  const match = USER_ID.exec(String(raw || ""));
  if (!match) throw new PointsError("Use a member mention or numeric user ID.");
  return match[1] || match[2];
}

function amountOf(raw, { allowAll = false, allowZero = false } = {}) {
  if (allowAll && String(raw).toLowerCase() === "all") return "all";
  if (!/^\d+$/.test(String(raw ?? ""))) throw new PointsError(`Use a whole points amount from ${allowZero ? 0 : 1} to 1,000,000.`);
  const amount = Number(raw);
  if (!Number.isSafeInteger(amount) || amount < (allowZero ? 0 : 1) || amount > MAX_AMOUNT) {
    throw new PointsError(`Use a whole points amount from ${allowZero ? 0 : 1} to 1,000,000.`);
  }
  return amount;
}

function reasonOf(raw) {
  const reason = String(raw || "").trim();
  if (!reason || reason.length > MAX_REASON) throw new PointsError("Include a reason from 1 to 500 characters for the points history.");
  return reason;
}

async function requireMember(guild, id) {
  let member;
  try {
    member = await guild.members.fetch({ user: id, force: true });
  } catch (err) {
    if (err.code !== 10007) throw err;
  }
  if (!member) throw new PointsError("That member is not in this server. Check the user ID.");
  if (member.user?.bot) throw new PointsError("Choose a human member; bot accounts cannot receive or lose wallet points through these commands.");
  return member;
}

function card(title, description, color = ACCENT) {
  return new EmbedBuilder().setColor(color).setTitle(title).setDescription(description);
}

function shortReason(raw, length) {
  const text = escapeMarkdown(String(raw || "").replace(/\s+/g, " ").trim());
  const clipped = truncateText(text, length);
  return text.length > length ? clipped.replace(/\\+…$/, "…") : clipped;
}

function historyLine(row) {
  const labels = { credit: "+", debit: "−", transfer_in: "+", transfer_out: "−", set_credit: "+", set_debit: "−", set_unchanged: "" };
  const action = {
    credit: "added", debit: "removed", transfer_in: "transfer in", transfer_out: "transfer out",
    set_credit: "balance set", set_debit: "balance set", set_unchanged: "balance set (unchanged)",
  }[row.action] || "adjustment";
  const actor = /^\d{1,32}$/.test(String(row.actor_id)) ? `<@${row.actor_id}>` : "staff";
  const counterparty = /^\d{1,32}$/.test(String(row.counterparty_id)) ? `; ${row.action === "transfer_in" ? "from" : "to"} <@${row.counterparty_id}>` : "";
  const atMs = new Date(row.created_at).getTime();
  const date = Number.isFinite(atMs) ? ` <t:${Math.floor(atMs / 1000)}:d>` : "";
  const prefix = `${labels[row.action] || ""}${displayAmount(row.amount)} ${action} by ${actor}${counterparty}${date}`;
  return `${prefix}\n${shortReason(row.reason, Math.max(10, 170 - prefix.length - 1))}`;
}

function adjustmentOptions(sub, minimum) {
  return sub
    .addUserOption(option => option.setName("user").setDescription("Member whose wallet to update").setRequired(true))
    .addIntegerOption(option => option.setName("amount").setDescription(minimum === 0 ? "New wallet balance" : "Number of points").setMinValue(minimum).setMaxValue(MAX_AMOUNT).setRequired(true))
    .addStringOption(option => option.setName("reason").setDescription("Reason shown publicly and saved in points history").setMinLength(1).setMaxLength(MAX_REASON).setRequired(true));
}

function currencyDefinition() {
  return new SlashCommandBuilder()
    .setName("currency").setDescription("Manage points wallets and review staff adjustments").setDMPermission(false)
    .addSubcommand(sub => adjustmentOptions(sub.setName("add").setDescription("Award points to a member"), 1))
    .addSubcommand(sub => adjustmentOptions(sub.setName("remove").setDescription("Deduct points from a member"), 1))
    .addSubcommand(sub => adjustmentOptions(sub.setName("set").setDescription("Set a member's wallet to an exact balance"), 0))
    .addSubcommand(sub => sub.setName("transfer").setDescription("Move points to another account")
      .addStringOption(option => option.setName("from").setDescription("Source member mention or user ID; may have left the server").setMinLength(1).setMaxLength(40).setRequired(true))
      .addUserOption(option => option.setName("to").setDescription("Current member receiving the points").setRequired(true))
      .addStringOption(option => option.setName("amount").setDescription("Number of points to transfer, or all").setMinLength(1).setMaxLength(16).setRequired(true))
      .addStringOption(option => option.setName("reason").setDescription("Reason shown publicly and saved in points history").setMinLength(1).setMaxLength(MAX_REASON).setRequired(true)))
    .addSubcommand(sub => sub.setName("history").setDescription("Review a member's latest 10 staff adjustments")
      .addStringOption(option => option.setName("user").setDescription("Member mention or user ID; may have left the server").setMinLength(1).setMaxLength(40).setRequired(true)))
    .toJSON();
}

export function registerPoints(register) {
  const guarded = (handler, { admin = false } = {}) => async ({ interaction }) => {
    const respond = embed => interaction.deferred
      ? interaction.editReply({ embeds: [embed], allowedMentions: { parse: [], repliedUser: false } })
      : privateReply(interaction, { embeds: [embed] });
    const report = err => {
      if (!(err instanceof PointsError) && !(err instanceof RewardsAccessError)) {
        logger.error("points.command.failed", { guildId: interaction.guildId, userId: interaction.user.id, error: logger.serializeError(err) });
      }
      return respond(card("Points unavailable", err instanceof PointsError || err instanceof RewardsAccessError ? err.message : "Points are unavailable right now. Check the balance and history before retrying an adjustment.", 0xED4245));
    };
    try {
      if (admin) assertRewardsAccess(interaction, "currency", "points.admin");
      else assertShopMemberAccess(interaction, "balance");
      if (admin && !isAdminOrPrivileged(interaction)) throw new PointsError("You do not have permission to manage points.");
    } catch (err) {
      return report(err);
    }
    // Staff adjustments are public for accountability; personal balances stay private.
    await interaction.deferReply(admin ? {} : { flags: MessageFlags.Ephemeral });
    try {
      return await handler(interaction, respond);
    } catch (err) {
      return report(err);
    }
  };

  register.slash(
    new SlashCommandBuilder().setName("balance").setDescription("Check your points wallet privately").setDMPermission(false)
      .addUserOption(option => option.setName("user").setDescription("Member to check; viewing another member requires staff access"))
      .toJSON(),
    guarded(async (interaction, respond) => {
      const target = interaction.options.getUser("user");
      const targetId = target ? userId(target.id) : interaction.user.id;
      const isOwnWallet = targetId === interaction.user.id;
      if (!isOwnWallet && !isAdminOrPrivileged(interaction)) throw new PointsError("You can only view your own balance. Run /balance without a user, or select yourself.");
      const balance = await walletBalance(interaction.guildId, targetId);
      return respond(card(isOwnWallet ? "Your wallet" : "Member wallet", isOwnWallet
        ? `**${displayAmount(balance)} points**\n\nEarn points through loot, trivia, and scramble. Spend them on permanent cosmetics in /shop.`
        : `<@${targetId}>\n**${displayAmount(balance)} points**`));
    }), { category: "Tools" }
  );

  register.slash(currencyDefinition(), guarded(async (interaction, respond) => {
    const sub = interaction.options.getSubcommand();
    const guildId = interaction.guildId;
    const actorId = interaction.user.id;
    if (["add", "remove", "set"].includes(sub)) {
      const targetId = userId(interaction.options.getUser("user", true)?.id);
      const amount = amountOf(interaction.options.getInteger("amount", true), { allowZero: sub === "set" });
      const reason = reasonOf(interaction.options.getString("reason", true));
      await requireMember(interaction.guild, targetId);
      if (sub === "set") {
        const result = await setPoints({ guildId, actorId, userId: targetId, amount, reason });
        return respond(card("Balance updated", `<@${targetId}>\n**${displayAmount(result.previousBalance)} → ${displayAmount(result.balance)} points**\n\nReason: ${shortReason(reason, 1000)}`));
      }
      const result = await adjustPoints({ guildId, actorId, userId: targetId, amount, action: sub === "add" ? "credit" : "debit", reason });
      return respond(card(sub === "add" ? "Points added" : "Points removed", `${sub === "add" ? "Added" : "Removed"} **${displayAmount(amount)} points** ${sub === "add" ? "to" : "from"} <@${targetId}>.\n\nWallet balance: **${displayAmount(result.balance)} points**\nReason: ${shortReason(reason, 1000)}`));
    }
    if (sub === "transfer") {
      const fromUserId = userId(interaction.options.getString("from", true));
      const toUserId = userId(interaction.options.getUser("to", true)?.id);
      const amount = amountOf(interaction.options.getString("amount", true), { allowAll: true });
      const reason = reasonOf(interaction.options.getString("reason", true));
      if (fromUserId === toUserId) throw new PointsError("Choose two different accounts for a transfer.");
      await requireMember(interaction.guild, toUserId);
      const result = await transferPoints({ guildId, actorId, fromUserId, toUserId, amount, reason });
      return respond(card("Points transferred", `**${displayAmount(result.amount)} points** moved from <@${fromUserId}> to <@${toUserId}>.\n\nSource balance: **${displayAmount(result.fromBalance)}**\nDestination balance: **${displayAmount(result.toBalance)}**\n\nReason: ${shortReason(reason, 1000)}`));
    }
    if (sub === "history") {
      const targetId = userId(interaction.options.getString("user", true));
      const rows = await listPointAdjustments(guildId, targetId, 10);
      return respond(card("Staff points history", `<@${targetId}> · Latest 10 adjustments\n\n${rows.slice(0, 10).map(historyLine).join("\n\n") || "No staff adjustments yet."}`));
    }
    throw new PointsError("Choose add, remove, set, transfer, or history.");
  }, { admin: true }), { admin: true, category: "Tools" });
}
