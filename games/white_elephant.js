// Host-operated White Elephant. Players choose in chat; only the host/admin records moves.
// Like the other hosted games, active games and the latest result are kept in memory.
import { randomUUID } from "node:crypto";
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags,
  ModalBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle, escapeMarkdown,
} from "discord.js";
import {
  canManageCtx, createBoard, createGameManager, makeGameQoL, mention, parseMentionIdsInOrder,
  reply, requireCanManage, requireSameChannel, shuffleInPlace, withGameSubcommands,
} from "./framework.js";
import {
  createWhiteElephantState, startGame, openGift, stealGift, undoMove, legalStealTargets,
} from "./white_elephant_state.js";

const COLOR = 0x608da8;
const NO_MENTIONS = { parse: [] };
const clip = (text, max) => text.length > max ? `${text.slice(0, max - 1)}…` : text;
const label = (gift) => clip(escapeMarkdown(gift.label), 120);

function fieldsForLines(name, lines) {
  const fields = [];
  let value = "";
  for (const line of lines) {
    if (value && value.length + line.length + 1 > 950) {
      fields.push({ name: fields.length ? `${name} (continued)` : name, value });
      value = "";
    }
    value += `${value ? "\n" : ""}${line}`;
  }
  if (value) fields.push({ name: fields.length ? `${name} (continued)` : name, value });
  return fields;
}

function helpEmbed() {
  return new EmbedBuilder().setColor(COLOR).setTitle("White Elephant · help")
    .setDescription("Players make their choices in chat. The host records every move and the bot tracks the game.")
    .addFields(
      { name: "Set up", value: "`/whiteelephant players:<mentions in order>`\nPaste one prize per player in the private form, review the numbered list, then use `!we start`. Optional: `order:random`, `steal_limit:3`." },
      { name: "Host / admin", value: "`!we open <box>` · `!we steal @holder`\n`!we undo` · `!we nudge` · `!we cancel`\nThe chooser comes from the current turn. Host controls on the board do the same thing." },
      { name: "Anyone", value: "`!we status` · `!we history` · `!we results`\n`!we rules` · `!we help`" },
    ).setFooter({ text: "One White Elephant per server · Commands stay in the game channel · State resets on bot restart" });
}

function rulesEmbed(limit = 3) {
  return new EmbedBuilder().setColor(COLOR).setTitle("White Elephant · rules")
    .setDescription([
      "1. Follow the announced player order. Choose a wrapped gift or steal an opened gift.",
      "2. A steal transfers the gift. The person who lost it immediately chooses a box or another gift.",
      "3. You cannot immediately take back the gift you just lost. There is no limit on how often a person can be stolen from.",
      `4. Each gift freezes on steal **${limit}**. Its count follows the gift across all owners.`,
      "5. A gift may change hands more than once in the same replacement chain.",
      "6. Opening a box ends that scheduled turn. Continue to the next scheduled player.",
      "7. The final opening ends the game, with one gift per player. There is no extra first-player turn.",
    ].join("\n\n"));
}

function controlId(game, action) {
  return `we:control:${game.gameId}:${game.revision}:${action}`;
}

function controls(game) {
  if (game.phase === "cancelled") return [];
  if (game.phase === "draft") return [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(controlId(game, "start")).setLabel("Start game").setStyle(ButtonStyle.Primary),
  )];
  const rows = [];
  if (game.phase === "running") {
    const wrapped = game.gifts.filter((g) => !g.ownerId);
    if (wrapped.length) rows.push(new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder().setCustomId(controlId(game, "open"))
        .setPlaceholder("Host: open a wrapped gift").addOptions(wrapped.map((g) => ({
          label: `Open box #${g.id}`, value: String(g.id),
          ...(game.disclosedGiftIds.includes(g.id) ? { description: clip(`Previously revealed: ${g.label}`, 100) } : {}),
        }))),
    ));
    const targets = legalStealTargets(game);
    if (targets.length) rows.push(new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder().setCustomId(controlId(game, "steal"))
        .setPlaceholder("Host: steal an opened gift").addOptions(targets.map((g) => ({
          label: clip(`#${g.id} ${g.label}`, 100), value: g.ownerId,
          description: clip(`Held by ${game.playerNames?.[g.ownerId] || `player ${game.playerOrder.indexOf(g.ownerId) + 1}`} · Steals: ${g.stealCount}/${game.stealLimit}`, 100),
        }))),
    ));
  }
  const buttons = [new ButtonBuilder().setCustomId(controlId(game, "rules"))
    .setLabel("View rules").setStyle(ButtonStyle.Secondary)];
  if (game.phase === "running") buttons.unshift(new ButtonBuilder().setCustomId(controlId(game, "nudge"))
    .setLabel("Prompt chooser").setStyle(ButtonStyle.Secondary));
  if (game.history.length) buttons.push(new ButtonBuilder().setCustomId(controlId(game, "undo"))
    .setLabel("Undo last move").setStyle(ButtonStyle.Secondary));
  rows.push(new ActionRowBuilder().addComponents(buttons));
  return rows;
}

function boardPayload(game, { interactive = true } = {}) {
  const complete = game.phase === "completed";
  const cancelled = game.phase === "cancelled";
  const embed = new EmbedBuilder().setColor(complete ? 0x579879 : COLOR)
    .setTitle(`White Elephant · ${complete ? "final prizes" : cancelled ? "cancelled" : game.phase === "draft" ? "ready to start" : `turn ${game.scheduledIndex + 1}/${game.playerOrder.length}`}`);
  if (game.phase === "running") {
    const responding = game.actorId !== game.playerOrder[game.scheduledIndex] || game.justLostGiftId != null;
    embed.setDescription(`**Choosing now: ${mention(game.actorId)}**${responding ? " — your gift was stolen" : ""}\nChoose a wrapped box or steal an eligible gift.\nHost: ${mention(game.hostId)}`);
  } else {
    embed.setDescription(complete ? "Every player holds one gift. This is the final transfer checklist."
      : cancelled ? "The game stopped before completion. These holdings are not final winners."
        : `Host: ${mention(game.hostId)}\nReview the setup privately, then use \`!we start\`.`);
  }
  const wrapped = game.gifts.filter((g) => !g.ownerId);
  if (!complete) {
    embed.addFields({ name: `Wrapped gifts · ${wrapped.length} remaining`, value: wrapped.map((g) => `\`#${g.id}\``).join("  ") || "None" });
    const known = wrapped.filter((g) => game.disclosedGiftIds.includes(g.id));
    if (known.length) embed.addFields(fieldsForLines("Previously revealed · contents remain known", known.map((g) => `#${g.id} — ${label(g)}`)));
  }
  embed.addFields(fieldsForLines(complete ? "Prize distribution" : "Players · scheduled order", game.playerOrder.map((uid, i) => {
    const gift = game.gifts.find((g) => g.ownerId === uid);
    const status = gift ? `**#${gift.id}** ${label(gift)} · ${gift.stealCount}/${game.stealLimit}${gift.stealCount >= game.stealLimit ? " · 🔒 frozen" : ""}`
      : uid === game.actorId ? "**choosing…**" : cancelled ? "no gift" : "waiting";
    return `${i + 1}. ${mention(uid)} — ${status}`;
  })));
  if (game.phase === "running") {
    const next = game.playerOrder[game.scheduledIndex + 1];
    embed.addFields({ name: "Next scheduled player", value: next ? mention(next) : "Final turn — resolve this choice to finish", inline: true });
    const eligible = legalStealTargets(game);
    embed.addFields({ name: "Eligible gifts to steal", value: eligible.length ? eligible.map((g) => `#${g.id}`).join(" · ") : "None — open a box", inline: true });
  }
  embed.setFooter({ text: `Host records choices · Gifts freeze after ${game.stealLimit} steals · !we help` });
  return { embeds: [embed], components: interactive ? controls(game) : [], allowedMentions: NO_MENTIONS };
}

function setupPayload(game) {
  const duplicateIds = game.gifts.filter((g, i, all) => all.some((other, j) => i !== j && other.label === g.label)).map((g) => `#${g.id}`);
  const embed = new EmbedBuilder().setColor(COLOR).setTitle("White Elephant · private setup")
    .setDescription(`**${game.playerOrder.length} players · ${game.gifts.length} gifts · freeze after ${game.stealLimit} steals**\nNumbering follows your prize lines. Contents stay hidden until opened.\n\n${game.playerOrder.map((uid, i) => `${i + 1}. ${mention(uid)}`).join("\n")}`)
    .addFields(fieldsForLines("Gift contents · host only", game.gifts.map((g) => `**#${g.id}** — ${label(g)}`)))
    .setFooter({ text: "Review this list, then start the game. To replace the setup, cancel the draft and run /whiteelephant again." });
  if (duplicateIds.length) embed.addFields({ name: "Matching prize descriptions", value: `${duplicateIds.join(", ")} have matching descriptions. Each numbered gift is a separate prize.` });
  return { embeds: [embed], components: controls(game), allowedMentions: NO_MENTIONS };
}

function parsePlayerIds(raw) {
  const ids = parseMentionIdsInOrder(raw);
  const remainder = String(raw ?? "").replace(/<@!?\d+>/g, "").replace(/[\s,;]+/g, "");
  if (remainder || ids.length < 2 || ids.length > 25 || new Set(ids).size !== ids.length) {
    throw new Error("Provide 2–25 distinct player mentions in order, for example: @Matt @Aurey @Face.");
  }
  return ids;
}

function parsePrizes(raw, count) {
  const lines = String(raw ?? "").replace(/\r\n/g, "\n").trim().split("\n").map((s) => s.trim());
  if (lines.length !== count || lines.some((s) => !s || s.length > 100)) {
    throw new Error(`Provide exactly ${count} nonblank prize lines, each at most 100 characters. No gifts are added or removed automatically.`);
  }
  return lines;
}

async function respond(ctx, payload) {
  if (!ctx.interaction) return reply(ctx, payload);
  const interaction = ctx.interaction;
  if (interaction.deferred && !interaction.replied) return interaction.editReply(payload);
  if (interaction.replied || interaction.deferred) return interaction.followUp({ ...payload, flags: MessageFlags.Ephemeral });
  return interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
}

function notice(text, title = "White Elephant") {
  return { embeds: [new EmbedBuilder().setColor(COLOR).setTitle(title).setDescription(text)], allowedMentions: NO_MENTIONS };
}

function actionText(action, game) {
  if (action.kind === "start") return `The player order is locked. ${mention(game.actorId)} chooses first.`;
  if (action.kind === "open") return `${mention(action.actorId)} opened **#${action.giftId} — ${clip(escapeMarkdown(action.label), 120)}**.${action.completed ? " Everyone now holds one gift." : ""}`;
  if (action.kind === "steal") return `${mention(action.actorId)} stole **#${action.giftId} — ${clip(escapeMarkdown(action.label), 120)}** from ${mention(action.fromId)}.${action.frozen ? " **This gift is now frozen.**" : ""}`;
  if (action.kind === "nudge") return "A choice is still pending. Tell the host which box or gift you want.";
  if (action.kind === "undo") return `Reversed: ${actionText({ ...action.action, completed: false, frozen: false }, game)}\nOwnership, steal counts, and the current choice have been restored. Previously revealed contents remain known.`;
  return "The game was cancelled. No final winners were declared.";
}

export function registerWhiteElephant(register) {
  const manager = createGameManager({ id: "we", prettyName: "White Elephant", scope: "guild" });
  const last = new Map();
  const pending = new Map();
  const busy = new Set();
  const getGame = (guildId) => manager.getState({ guildId }) || last.get(guildId);

  async function refreshBoard(game, channel) {
    const payload = boardPayload(game);
    const board = createBoard(game);
    if (!game.messageId || !(await board.update(payload))) await board.post(channel, payload);
  }

  async function announce(game, action, channel) {
    const payload = notice(actionText(action, game), action.kind === "undo" ? "White Elephant · correction" : "White Elephant · move");
    if (action.kind === "start") payload.embeds.push(rulesEmbed(game.stealLimit));
    if (game.phase === "running") {
      payload.content = mention(game.actorId);
      payload.embeds[0].addFields({ name: "Choose next", value: `${mention(game.actorId)}, open a wrapped box or steal another eligible gift.` });
      payload.allowedMentions = { parse: [], users: [game.actorId] };
    }
    await channel.send(payload);
  }

  async function mutate(ctx, game, expectedRevision, kind, value) {
    const guildId = game.guildId;
    if (busy.has(guildId)) return respond(ctx, notice("A move is being recorded. Wait for the board to update before trying again."));
    if (getGame(guildId) !== game || game.revision !== expectedRevision) return respond(ctx, notice("The turn changed. Check the current board before recording another choice."));
    const sourceId = ctx.message?.id || ctx.interaction?.id;
    if (sourceId && game.processedIds.has(sourceId)) return respond(ctx, notice("That command has already been recorded."));
    busy.add(guildId);
    try {
      let action;
      try {
        if (kind === "start") action = startGame(game);
        else if (kind === "open") action = openGift(game, value);
        else if (kind === "steal") action = stealGift(game, value);
        else if (kind === "undo") {
          if (game.phase === "cancelled") throw new Error("A cancelled game cannot be reopened. Start a new game with `/whiteelephant`.");
          action = undoMove(game);
        }
        else if (kind === "cancel") {
          if (!["draft", "running"].includes(game.phase)) throw new Error("Only an active game or draft can be cancelled.");
          game.phase = "cancelled";
          game.revision++;
          action = { kind: "cancel" };
        } else if (kind === "nudge") {
          if (game.phase !== "running") throw new Error("Start the game before prompting a chooser.");
          await announce(game, { kind: "nudge" }, ctx.message?.channel || ctx.interaction.channel);
          return respond(ctx, notice(`Prompted ${mention(game.actorId)}.`));
        }
      } catch (err) {
        return respond(ctx, notice(err.message));
      }
      if (sourceId) game.processedIds.add(sourceId);
      if (["completed", "cancelled"].includes(game.phase)) {
        last.set(guildId, game);
        manager.stop({ guildId });
      } else manager.setState({ guildId }, game);
      const channel = ctx.message?.channel || ctx.interaction.channel;
      let boardFailed = false;
      try { await refreshBoard(game, channel); } catch { boardFailed = true; }
      try { await announce(game, action, channel); } catch { boardFailed = true; }
      if (ctx.interaction || boardFailed) await respond(ctx, notice(boardFailed
        ? "The move was recorded, but Discord could not display every update. Use `!we status` to restore the board; do not repeat the move."
        : "Recorded. The game board is up to date."));
    } finally {
      busy.delete(guildId);
    }
  }

  register.slash({
    name: "whiteelephant", description: "Host White Elephant with private prizes and an embed game board",
    options: [
      { type: 3, name: "players", description: "2–25 player mentions in their scheduled order", required: true },
      { type: 3, name: "order", description: "Keep the supplied order or randomize it", choices: [{ name: "Listed order", value: "listed" }, { name: "Random order", value: "random" }] },
      { type: 4, name: "steal_limit", description: "Lifetime steals before a gift freezes (default 3)", min_value: 1, max_value: 10 },
    ],
  }, async ({ interaction }) => {
    const ctx = { interaction };
    if (!interaction.guildId) return respond(ctx, notice("Use this command in a server."));
    if (manager.isActive(ctx)) return respond(ctx, notice("A White Elephant game or draft already exists. Use `!we status` in its channel, or cancel it first."));
    let playerIds;
    try { playerIds = parsePlayerIds(interaction.options.getString("players")); }
    catch (err) { return respond(ctx, notice(err.message)); }
    const stealLimit = interaction.options.getInteger("steal_limit") ?? 3;
    if (!Number.isInteger(stealLimit) || stealLimit < 1 || stealLimit > 10) return respond(ctx, notice("The steal limit must be an integer from 1 to 10."));
    if (interaction.options.getString("order") === "random") shuffleInPlace(playerIds);
    for (const [key, setup] of pending) if (setup.expiresAt < Date.now() || (setup.hostId === interaction.user.id && setup.guildId === interaction.guildId)) pending.delete(key);
    const token = randomUUID();
    pending.set(token, { playerIds, stealLimit, hostId: interaction.user.id, guildId: interaction.guildId, channelId: interaction.channelId, expiresAt: Date.now() + 600_000 });
    const input = new TextInputBuilder().setCustomId("prizes").setLabel(`Exactly ${playerIds.length} prizes, one per line`)
      .setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(3000)
      .setPlaceholder("GoldenBreloom F 1088\nDarkTyranitar (?) 353\nGoldenGabite M 4499");
    await interaction.showModal(new ModalBuilder().setCustomId(`we_setup:${token}`).setTitle("White Elephant · private prizes")
      .addComponents(new ActionRowBuilder().addComponents(input)));
  });

  register.component("we_setup:", async ({ interaction }) => {
    if (!interaction.isModalSubmit?.()) return;
    const ctx = { interaction };
    const token = interaction.customId.slice("we_setup:".length);
    const setup = pending.get(token);
    if (!setup || setup.expiresAt < Date.now() || setup.hostId !== interaction.user.id || setup.guildId !== interaction.guildId || setup.channelId !== interaction.channelId) {
      return respond(ctx, notice("This setup form expired or belongs to another host/channel. Run `/whiteelephant` again."));
    }
    if (manager.isActive(ctx)) return respond(ctx, notice("A game or draft already exists. Cancel it before replacing the setup."));
    let prizes;
    try { prizes = parsePrizes(interaction.fields.getTextInputValue("prizes"), setup.playerIds.length); }
    catch (err) { return respond(ctx, notice(`${err.message}\nRun \`/whiteelephant\` again to reopen the form.`)); }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const members = await interaction.guild.members.fetch({ user: setup.playerIds });
      if (pending.get(token) !== setup || setup.expiresAt < Date.now()) throw new Error("This form was replaced or expired. Use your latest setup form.");
      if (setup.playerIds.some((uid) => !members.get(uid) || members.get(uid).user.bot)) throw new Error("Every player must be a real member of this server, and bots cannot play.");
      const game = Object.assign(createWhiteElephantState({ playerIds: setup.playerIds, prizes, stealLimit: setup.stealLimit }), {
        hostId: setup.hostId, guildId: setup.guildId, channelId: setup.channelId,
        gameId: token, client: interaction.client, messageId: null, processedIds: new Set(),
        playerNames: Object.fromEntries(setup.playerIds.map((uid) => [uid, members.get(uid).displayName || members.get(uid).user.username || `player ${setup.playerIds.indexOf(uid) + 1}`])),
      });
      const started = manager.tryStart(ctx, game);
      if (!started.ok) throw new Error(started.errorText);
      pending.delete(token);
      await respond(ctx, setupPayload(started.state));
    } catch (err) {
      await respond(ctx, notice(`Could not finish setup: ${err.message}`));
    }
  });

  async function handleCommand({ message, rest }) {
    const ctx = { message };
    const [rawCommand = "help", ...parts] = String(rest ?? "").trim().split(/\s+/).filter(Boolean);
    const command = rawCommand.toLowerCase();
    const game = getGame(message.guildId);
    if (command === "help") return respond(ctx, { embeds: [helpEmbed()] });
    if (command === "rules") return respond(ctx, { embeds: [rulesEmbed(game?.stealLimit)] });
    if (!game) return respond(ctx, notice("No White Elephant game yet. Use `/whiteelephant` to set one up."));
    if (!(await requireSameChannel(ctx, game, manager))) return;
    if (command === "status") {
      if (busy.has(game.guildId)) return respond(ctx, notice("The board is updating. Try again in a moment."));
      busy.add(game.guildId);
      try {
        if (game.phase === "running") await refreshBoard(game, message.channel);
        return await respond(ctx, boardPayload(game, { interactive: false }));
      } finally {
        busy.delete(game.guildId);
      }
    }
    if (command === "results") return respond(ctx, game.phase === "completed" ? boardPayload(game, { interactive: false }) : notice(game.phase === "cancelled"
      ? "This game was cancelled. No final winners were declared."
      : "The game is not complete. Final results are available after everyone has one gift."));
    if (command === "history") {
      const entries = game.history.slice(-15);
      const embed = new EmbedBuilder().setColor(COLOR).setTitle("White Elephant · recent moves")
        .setDescription(entries.length ? entries.map(({ action }, i) => `${game.history.length - entries.length + i + 1}. ${actionText(action, game)}`).join("\n\n") : "No moves recorded yet.")
        .setFooter({ text: "Up to 15 latest moves · Undo removes the reversed move from this list" });
      return respond(ctx, { embeds: [embed] });
    }
    if (!["start", "open", "steal", "undo", "nudge", "cancel"].includes(command)) return respond(ctx, notice("Unknown command. Use `!we help` for the command list."));
    const revision = game.revision;
    if (!(await requireCanManage(ctx, game, { ownerField: "hostId", managerLabel: "White Elephant" }))) return;
    let value;
    if (command === "open") {
      if (parts.length !== 1 || !/^\d+$/.test(parts[0])) return respond(ctx, notice("Usage: `!we open <box number>`"));
      value = Number(parts[0]);
    } else if (command === "steal") {
      const match = /^<@!?(\d+)>$/.exec(parts.join(" "));
      if (!match) return respond(ctx, notice("Usage: `!we steal @holder` — mention the person holding the gift."));
      value = match[1];
    } else if (parts.length) return respond(ctx, notice(`Usage: \`!we ${command}\``));
    return mutate(ctx, game, revision, command, value);
  }

  const helpText = { embeds: [helpEmbed()] };
  const rulesText = ({ message }) => ({ embeds: [rulesEmbed(getGame(message.guildId)?.stealLimit)] });
  register("!we", withGameSubcommands({
    helpText, rulesText, onStart: handleCommand,
    onStatus: ({ message }) => handleCommand({ message, rest: "status" }),
  }), "!we — host White Elephant with an embed board; !we help", { helpTier: "primary", aliases: ["!whiteelephant"] });
  makeGameQoL(register, {
    manager: { ...manager, getState: (ctx) => getGame(ctx.guildId || ctx.message?.guildId || ctx.interaction?.guildId) },
    id: "we", prettyName: "White Elephant", helpText, rulesText,
    renderStatus: (game) => boardPayload(game, { interactive: false }),
    cancel: (_game, { message }) => handleCommand({ message, rest: "cancel" }),
  });

  register.component("we:control:", async ({ interaction }) => {
    const ctx = { interaction };
    const [, , gameId, rawRevision, command] = String(interaction.customId).split(":");
    const game = getGame(interaction.guildId);
    if (!game || game.gameId !== gameId || game.channelId !== interaction.channelId || (interaction.message?.id && game.messageId && interaction.message.id !== game.messageId)) {
      return respond(ctx, notice("This control belongs to an old game board. Use `!we status` for the current game."));
    }
    if (command === "rules") return respond(ctx, { embeds: [rulesEmbed(game.stealLimit)] });
    if (!canManageCtx(ctx, game, "hostId")) return respond(ctx, notice("Only the host/admin can record choices. Tell the host your choice in chat."));
    if (Number(rawRevision) !== game.revision) return respond(ctx, notice("The turn changed. Use the controls on the current board."));
    if (!["start", "open", "steal", "undo", "nudge"].includes(command)) return;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const value = command === "open" ? Number(interaction.values?.[0]) : interaction.values?.[0];
    return mutate(ctx, game, Number(rawRevision), command, value);
  });
}

export const __testables = { boardPayload, setupPayload, helpEmbed, rulesEmbed, parsePlayerIds, parsePrizes };
