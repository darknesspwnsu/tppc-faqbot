import { escapeMarkdown } from "discord.js";
import { isAdminOrPrivileged } from "../auth.js";
import { logger } from "../shared/logger.js";
import { PointsError, walletBalance, adjustPoints, transferPoints, listPointAdjustments } from "./points_store.js";

const USER_ID = /^(?:<@!?(\d{1,32})>|(\d{1,32}))$/;
const MAX_AMOUNT = 1_000_000;
const MAX_REASON = 500;

function userId(raw) {
  const match = USER_ID.exec(String(raw || ""));
  if (!match) throw new PointsError("Use a member mention or numeric user ID.");
  return match[1] || match[2];
}

function amountOf(raw, allowAll = false) {
  if (allowAll && String(raw).toLowerCase() === "all") return "all";
  if (!/^\d+$/.test(String(raw || ""))) throw new PointsError("Use a whole points amount from 1 to 1,000,000.");
  const amount = Number(raw);
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > MAX_AMOUNT) {
    throw new PointsError("Use a whole points amount from 1 to 1,000,000.");
  }
  return amount;
}

function reasonOf(tokens) {
  const reason = tokens.join(" ").trim();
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

const displayAmount = value => Number(value).toLocaleString("en-US");

function shortReason(raw, length) {
  const text = escapeMarkdown(String(raw || "").replace(/\s+/g, " ").trim());
  if (text.length <= length) return text;
  return `${text.slice(0, Math.max(0, length - 1)).replace(/\\+$/, "")}…`;
}

function historyLine(row) {
  const labels = { credit: "+", debit: "−", transfer_in: "+", transfer_out: "−" };
  const action = { credit: "credit", debit: "debit", transfer_in: "transfer in", transfer_out: "transfer out" }[row.action] || "adjustment";
  const actor = /^\d{1,32}$/.test(String(row.actor_id)) ? `<@${row.actor_id}>` : "staff";
  const counterparty = /^\d{1,32}$/.test(String(row.counterparty_id)) ? `; ${row.action === "transfer_in" ? "from" : "to"} <@${row.counterparty_id}>` : "";
  const atMs = new Date(row.created_at).getTime();
  const date = Number.isFinite(atMs) ? ` <t:${Math.floor(atMs / 1000)}:d>` : "";
  const prefix = `${labels[row.action] || ""}${displayAmount(row.amount)} ${action} by ${actor}${counterparty}${date}`;
  return `${prefix} — ${shortReason(row.reason, Math.max(10, 170 - prefix.length - 3))}`;
}

function adminHelp(cmd) {
  return [
    `\`${cmd} credit <@member|user_id> <amount> <reason>\` — award contest or other points`,
    `\`${cmd} debit <@member|user_id> <amount> <reason>\` — deduct points without a negative balance`,
    `\`${cmd} transfer <@from|user_id> <@to|user_id> <amount|all> <reason>\` — move wallet points between accounts`,
    `\`${cmd} history <@member|user_id>\` — latest 10 staff adjustments`,
    "Amounts are whole numbers from 1 to 1,000,000; transfer all moves the full source balance. A reason is required. Adjustments affect the shared wallet, not activity leaderboard scores.",
  ].join("\n");
}

export function registerPoints(register) {
  const reply = (message, content) => message.reply({ content, allowedMentions: { parse: [], repliedUser: false } });
  const guarded = handler => async ctx => {
    if (!ctx.message.guildId) return reply(ctx.message, "Use points commands in a server.");
    try {
      return await handler(ctx);
    } catch (err) {
      if (!(err instanceof PointsError)) {
        logger.error("points.command.failed", { guildId: ctx.message.guildId, userId: ctx.message.author.id, error: logger.serializeError(err) });
      }
      return reply(ctx.message, err instanceof PointsError ? err.message : "Points are unavailable right now. Check the balance and history before retrying an adjustment.");
    }
  };

  register.expose({
    logicalId: "points.main", name: "points",
    help: "!points — check your shared points wallet balance",
    opts: { helpTier: "normal" },
    handler: guarded(async ({ message, rest, cmd }) => {
      const sub = String(rest || "").trim().toLowerCase();
      if (sub && sub !== "balance") {
        return reply(message, `Use \`${cmd}\` or \`${cmd} balance\` to check your wallet. Loot, trivia, and scramble all earn the same points.`);
      }
      const balance = await walletBalance(message.guildId, message.author.id);
      return reply(message, `You have **${displayAmount(balance)} points** in your wallet. Loot, trivia, and scramble all earn these points.`);
    }),
  });

  register.expose({
    logicalId: "points.admin", name: "pointsadmin",
    help: "!pointsadmin — credit, debit, transfer, or review wallet points",
    opts: { admin: true },
    handler: guarded(async ({ message, rest, cmd }) => {
      if (!isAdminOrPrivileged(message)) return reply(message, "You do not have permission to manage points.");
      const [rawSub = "", ...args] = String(rest || "").trim().split(/\s+/);
      const sub = rawSub.toLowerCase();
      const guildId = message.guildId;
      const actorId = message.author.id;
      if (sub === "credit" || sub === "debit") {
        if (args.length < 3) throw new PointsError(`Usage: ${cmd} ${sub} <@member|user_id> <amount> <reason>`);
        const targetId = userId(args[0]);
        const amount = amountOf(args[1]);
        const reason = reasonOf(args.slice(2));
        await requireMember(message.guild, targetId);
        const result = await adjustPoints({ guildId, actorId, userId: targetId, amount, action: sub, reason });
        return reply(message, `${sub === "credit" ? "Credited" : "Debited"} **${displayAmount(amount)} points** ${sub === "credit" ? "to" : "from"} <@${targetId}>. Wallet balance: **${displayAmount(result.balance)} points**. Reason saved in points history.`);
      }
      if (sub === "transfer") {
        if (args.length < 4) throw new PointsError(`Usage: ${cmd} transfer <@from|user_id> <@to|user_id> <amount|all> <reason>`);
        const fromUserId = userId(args[0]);
        const toUserId = userId(args[1]);
        const amount = amountOf(args[2], true);
        const reason = reasonOf(args.slice(3));
        if (fromUserId === toUserId) throw new PointsError("Choose two different accounts for a transfer.");
        await requireMember(message.guild, toUserId);
        const result = await transferPoints({ guildId, actorId, fromUserId, toUserId, amount, reason });
        return reply(message, `Transferred **${displayAmount(result.amount)} points** from <@${fromUserId}> to <@${toUserId}>. Source balance: **${displayAmount(result.fromBalance)}**; destination balance: **${displayAmount(result.toBalance)}**. Reason saved in points history.`);
      }
      if (sub === "history") {
        if (args.length !== 1) throw new PointsError(`Usage: ${cmd} history <@member|user_id>`);
        const targetId = userId(args[0]);
        const rows = await listPointAdjustments(guildId, targetId, 10);
        return reply(message, `**Recent staff points adjustments for <@${targetId}>**\n${rows.slice(0, 10).map(historyLine).join("\n") || "No staff adjustments yet."}`);
      }
      return reply(message, adminHelp(cmd));
    }),
  });
}
