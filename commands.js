/**
 * commands.js
 *
 * Unified registry for:
 *  - Bang commands: "!cmd ..."
 *  - Q commands: "?cmd ..." (legacy / collision-avoidance)
 *  - Slash commands: "/cmd ..."
 *  - Component interactions (buttons/select menus) via customId prefix routing
 *  - Passive message hooks
 *
 * Modules should register commands via the provided `register` function:
 *
 *   register("!foo", handler, help, opts)
 *   register.slash({ name, description, options? }, handler)
 *   register.component("prefix:", handler)
 *   register.onMessage(handler, { allowExternalBots: false }) // passive listener
 *   register.listener(handler, opts) // alias of onMessage
 *   register.expose({ logicalId, name, handler, help?, opts? }) // !/? exposure per guild
 *
 * Handlers:
 *  - Bang/Q: handler({ message, cmd, rest })
 *  - Slash: handler({ interaction })
 *  - Component: handler({ interaction })
 *  - onMessage/listener: handler({ message })
 */

import { REST, Routes, MessageFlags } from "discord.js";

import { registerContests } from "./contests/contests.js";
import { registerTrades } from "./trades/trades.js";
import { registerGames } from "./games/games.js";
import { registerRpg } from "./rpg/rpg.js";

import { registerInfo } from "./info/info.js";
import { registerTools } from "./tools/tools.js";
import { registerToybox } from "./toybox.js";

import { registerVerification } from "./verification/verification.js";

import { handleRarityInteraction } from "./tools/rarity.js";
import { handleLeaderboardInteraction } from "./rpg/leaderboard.js";
import { handlePokedexInteraction } from "./rpg/pokedex.js";
import { handleRpgInfoInteraction } from "./rpg/rpginfo.js";
import { isAdminOrPrivileged } from "./auth.js";
import { logger } from "./shared/logger.js";
import { metrics } from "./shared/metrics.js";
import { isAprilFoolsActive } from "./shared/april_fools.js";
import {
  DEFAULT_EXPOSURE,
  DEFAULT_SLASH_EXPOSURE,
  COMMAND_EXPOSURE_BY_GUILD,
  COMMAND_CHANNEL_POLICY_BY_GUILD,
  SLASH_EXPOSURE_BY_GUILD,
} from "./configs/command_exposure.js";


/* --------------------------------- config -------------------------------- */

const VALID_EXPOSURES = new Set(["bang", "q", "off"]);
if (!VALID_EXPOSURES.has(DEFAULT_EXPOSURE)) {
  console.warn(
    `[COMMANDS] Invalid DEFAULT_EXPOSURE="${DEFAULT_EXPOSURE}" (expected bang|q|off). Using "bang".`
  );
}

const VALID_SLASH_EXPOSURES = new Set(["on", "off"]);
if (!VALID_SLASH_EXPOSURES.has(DEFAULT_SLASH_EXPOSURE)) {
  console.warn(
    `[COMMANDS] Invalid DEFAULT_SLASH_EXPOSURE="${DEFAULT_SLASH_EXPOSURE}" (expected on|off). Using "on".`
  );
}


/* ------------------------------- registry core ------------------------------ */

export function buildCommandRegistry({ client } = {}) {
  // Bang commands (includes ? commands too; they’re both routed by dispatchMessage)
  const bang = new Map(); // nameLower -> entry

  // Slash commands
  const slash = new Map(); // nameLower -> { def, handler }

  // Component handlers (buttons/select menus), matched by customId prefix
  const components = []; // { prefix, handler }

  // Message hooks (passive listeners for normal chat input, games, triggers, etc.)
  const messageHooks = []; // { handler({ message }), allowExternalBots }

  function registerOnMessage(handler, { allowExternalBots = false } = {}) {
    if (typeof handler !== "function") {
      throw new Error("register.onMessage requires a function");
    }
    messageHooks.push({ handler, allowExternalBots });
  }

  function registerListener(handler, opts) {
    return registerOnMessage(handler, opts);
  }

  async function dispatchMessageHooks(message, extra = {}) {
    if (!messageHooks.length) return;
    const isExternalBot = message?.author?.bot && message.author.id !== client?.user?.id;
    for (const { handler, allowExternalBots } of messageHooks) {
      if (isExternalBot && !allowExternalBots) continue;
      try {
        await handler({ message, ...extra });
      } catch (err) {
        logger.error("command.message_hook.error", {
          error: logger.serializeError(err),
        });
      }
    }
  }

  function registerBang(name, handler, help = "", opts = {}) {
    const key = String(name).toLowerCase();
    if (bang.has(key)) {
      throw new Error(`[COMMANDS] Duplicate bang command registered: "${key}"`);
    }

    const entry = {
      name: key,
      handler,
      help,
      admin: Boolean(opts.admin),
      adminCategory: opts.adminCategory || null,
      allowOutsideAllowedChannels: Boolean(opts.allowOutsideAllowedChannels),
      matchInitialWord: Boolean(opts.matchInitialWord),
      canonical: true,
      canonicalName: key,
      category: opts.category || "Other",
      hideFromHelp: Boolean(opts.hideFromHelp),
      helpTier: opts.helpTier || "normal", // "primary" | "normal"
      exposeMeta: opts._exposeMeta || null, // { logicalId, baseName } when registered via register.expose
    };

    bang.set(key, entry);

    if (Array.isArray(opts.aliases)) {
      for (const alias of opts.aliases) {
        const akey = String(alias).toLowerCase();
        if (bang.has(akey)) {
          throw new Error(
            `[COMMANDS] Duplicate bang alias registered: "${akey}" (alias of "${key}")`
          );
        }
        // Copy the entry but mark canonical=false so we don't duplicate in help
        bang.set(akey, { ...entry, canonical: false, canonicalName: key });
      }
    }
  }

  function exposureFor(guildId, logicalId) {
    const g = COMMAND_EXPOSURE_BY_GUILD[String(guildId)];
    const exp = g?.[logicalId] ?? DEFAULT_EXPOSURE;
    return VALID_EXPOSURES.has(exp) ? exp : "bang";
  }

  function slashExposureFor(guildId, commandName) {
    const g = SLASH_EXPOSURE_BY_GUILD?.[String(guildId)];
    const exp = g?.[String(commandName)] ?? DEFAULT_SLASH_EXPOSURE;
    return VALID_SLASH_EXPOSURES.has(exp) ? exp : "on";
  }


  function channelPolicyFor(guildId, logicalId) {
    const g = COMMAND_CHANNEL_POLICY_BY_GUILD?.[String(guildId)];
    const p = g?.[logicalId];
    if (!p) return null;

    const allow = Array.isArray(p.allow) ? p.allow.map(String) : null;
    const deny = Array.isArray(p.deny) ? p.deny.map(String) : null;
    const silent = p.silent === undefined ? true : Boolean(p.silent);
    const allowAdminBypass = Boolean(p.allowAdminBypass);

    return {
      allow: allow && allow.length ? allow : null,
      deny: deny && deny.length ? deny : null,
      silent,
      allowAdminBypass,
    };
  }

  function allowedInChannel(message, logicalId) {
    const gid = message?.guildId;
    const cid = message?.channelId;
    if (!gid || !cid) return { ok: true, silent: false };

    const p = channelPolicyFor(gid, logicalId);
    if (!p) return { ok: true, silent: false };
    if (p.allowAdminBypass && isAdminOrPrivileged(message)) {
      return { ok: true, silent: p.silent };
    }

    if (p.deny && p.deny.includes(String(cid))) return { ok: false, silent: p.silent };
    if (p.allow && !p.allow.includes(String(cid))) return { ok: false, silent: p.silent };

    return { ok: true, silent: p.silent };
  }

  /**
   * Register a logical command that may be exposed as !cmd or ?cmd or disabled,
   * depending on guild policy.
   *
   * Requirements:
   * - Wrong prefix should be SILENT.
   * - "off" does not respond with anything.
   * - Aliases MUST mirror the canonical prefix (so we create !alias and ?alias too).
   *
   * Aliases should be supplied as bare names:
   *   opts.aliases: ["a", "aw"]
   * We also accept "!a"/"?a" and strip the prefix for backward compatibility.
   */
  function registerExposable({ logicalId, name, handler, help = "", opts = {} }) {
    const bangName = `!${name}`;
    const qName = `?${name}`;

    const rawAliases = Array.isArray(opts.aliases) ? opts.aliases : [];
    const aliasesBare = rawAliases
      .map((s) => String(s || "").trim())
      .filter(Boolean)
      .map((s) => (s.startsWith("!") || s.startsWith("?") ? s.slice(1) : s))
      .filter(Boolean);

    const bangAliases = aliasesBare.map((a) => `!${a}`);
    const qAliases = aliasesBare.map((a) => `?${a}`);

    const exposeMeta = { logicalId, baseName: name };

    // Register bang side with the help string (help is rewritten per-guild at render time)
    registerBang(
      bangName,
      async (ctx) => {
        const exp = exposureFor(ctx.message?.guildId, logicalId);
        if (exp === "bang") {
          const gate = allowedInChannel(ctx.message, logicalId);
          if (!gate.ok) {
            if (!gate.silent) {
              await ctx.message?.reply("This command isn’t allowed in this channel.");
            }
            return;
          }
          return handler(ctx);
        }
        return; // silent for q + off
      },
      help,
      { ...opts, aliases: bangAliases, _exposeMeta: exposeMeta }
    );

    // Register q side hidden from help; help renderer will rewrite the bang-side line per guild.
    registerBang(
      qName,
      async (ctx) => {
        const exp = exposureFor(ctx.message?.guildId, logicalId);
        if (exp === "q") {
          const gate = allowedInChannel(ctx.message, logicalId);
          if (!gate.ok) {
            if (!gate.silent) {
              await ctx.message?.reply("This command isn’t allowed in this channel.");
            }
            return;
          }
          return handler(ctx);
        }
        return; // silent for bang + off
      },
      "",
      { ...opts, aliases: qAliases, hideFromHelp: true, _exposeMeta: exposeMeta }
    );
  }

  function registerSlash(def, handler, opts = {}) {
    if (!def || !def.name) throw new Error("register.slash requires a { name, description } def");
    const key = String(def.name).toLowerCase();
    if (slash.has(key)) {
      throw new Error(`[COMMANDS] Duplicate slash command registered: "/${key}"`);
    }

    slash.set(key, {
      def,
      handler,
      autocomplete: typeof opts.autocomplete === "function" ? opts.autocomplete : null,
      meta: {
        admin: Boolean(opts.admin),
        adminCategory: opts.adminCategory || null,
        category: opts.category || "Other",
        hideFromHelp: Boolean(opts.hideFromHelp),
        helpTier: opts.helpTier || "normal", // "primary" | "normal"
      },
    });
  }

  function registerComponent(prefix, handler) {
    if (!prefix) throw new Error("register.component requires a customId prefix string");
    const p = String(prefix);

    if (components.some((c) => c.prefix === p)) {
      throw new Error(`[COMMANDS] Duplicate component prefix registered: "${p}"`);
    }

    components.push({ prefix: p, handler });
    components.sort((a, b) => b.prefix.length - a.prefix.length);
  }

  // Public `register` function (modules expect this)
  function register(name, handler, help = "", opts = {}) {
    return registerBang(name, handler, help, opts);
  }
  register.slash = registerSlash;
  register.component = registerComponent;
  register.onMessage = registerOnMessage;
  register.listener = registerListener;
  register.expose = registerExposable;

  function withCategory(baseRegister, category) {
    const wrapped = (name, handler, help = "", opts = {}) => {
      const merged = { ...opts };
      if (!merged.category) merged.category = category;
      return baseRegister(name, handler, help, merged);
    };

    wrapped.slash = (def, handler, opts = {}) => {
      const merged = { ...(opts || {}) };
      if (!merged.category) merged.category = category;
      return baseRegister.slash(def, handler, merged);
    };
    wrapped.component = baseRegister.component;
    wrapped.onMessage = baseRegister.onMessage;
    wrapped.listener = baseRegister.listener;

    // Crucial: apply category default to expose() too
    wrapped.expose = (payload) => {
      const next = { ...(payload || {}) };
      const o = { ...(next.opts || {}) };
      if (!o.category) o.category = category;
      next.opts = o;
      return baseRegister.expose(next);
    };

    return wrapped;
  }

  function escapeRegex(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function latencyBucket(ms) {
    if (ms < 100) return "lt100";
    if (ms < 250) return "lt250";
    if (ms < 500) return "lt500";
    if (ms < 1000) return "lt1000";
    if (ms < 3000) return "lt3000";
    return "gte3000";
  }

  /**
   * Build categorized help for a specific guild.
   * - Exposed commands are rewritten to show the correct prefix for that guild.
   * - "off" commands are hidden for that guild.
   *
   * If guildId is null (e.g. DMs), we treat it as DEFAULT_EXPOSURE.
   */
  function helpModel(guildId = null, viewerMessageLike = null) {
    const gid = guildId ? String(guildId) : null;
    const includeAdmin = viewerMessageLike ? isAdminOrPrivileged(viewerMessageLike) : false;

    // cat -> { userLines: [] }
    const byCat = new Map();
    const catOrder = [];

    function formatCategoryName(name) {
      const raw = String(name || "").trim();
      if (!raw) return "Other";
      const isAllCaps = raw === raw.toUpperCase();
      if (!isAllCaps) return raw;
      const lower = raw.toLowerCase();
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    }

    function ensureCat(cat) {
      const key = String(cat || "Other").toLowerCase();
      if (!byCat.has(key)) {
        byCat.set(key, { userLines: [], category: formatCategoryName(cat) });
        catOrder.push(key);
      } else {
        const entry = byCat.get(key);
        if (entry && entry.category === entry.category.toUpperCase() && cat !== cat.toUpperCase()) {
          entry.category = String(cat || entry.category);
        }
      }
      return byCat.get(key);
    }

    function pushLine(cat, line) {
      const bucket = ensureCat(cat);
      bucket.userLines.push(line);
    }

    // -------------------------
    // Bang/Q commands
    // -------------------------
    for (const entry of bang.values()) {
      const { help, admin, adminCategory, canonical, category, hideFromHelp, helpTier } = entry;

      if (!canonical) continue;
      if (!help) continue;
      if (hideFromHelp) continue;

      // Hide admin commands unless viewer can see them
      if (admin && !includeAdmin) continue;

      const cat = admin ? (adminCategory || "Admin") : (category || "Other");

      // Games category shows only primary commands
      if (String(cat).toLowerCase() === "games") {
        if (helpTier !== "primary") continue;
      }

      let line = String(help);

      // If exposable, rewrite based on guild policy (and hide if off)
      if (entry.exposeMeta) {
        const { logicalId, baseName } = entry.exposeMeta;
        const exp = exposureFor(gid, logicalId);

        if (exp === "off") continue;

        const displayCmd = exp === "q" ? `?${baseName}` : `!${baseName}`;
        const re = new RegExp(`[!?]${escapeRegex(baseName)}\\b`, "g");
        line = line.replace(re, displayCmd);
      }

      const baseName = entry.name.startsWith("!") ? entry.name.slice(1) : entry.name;
      if (!entry.exposeMeta && gid && exposureFor(gid, baseName) === "off") {
        continue;
      }

      pushLine(cat, line);
    }

    // -------------------------
    // Slash commands
    // -------------------------
    for (const { def, meta } of slash.values()) {
      const name = String(def?.name || "").trim();
      const desc = String(def?.description || "").trim();
      if (!name || !desc) continue;
      if (gid && slashExposureFor(gid, name) === "off") continue;

      const admin = Boolean(meta?.admin);
      const adminCategory = meta?.adminCategory || null;
      const hideFromHelp = Boolean(meta?.hideFromHelp);
      const cat = admin ? (adminCategory || "Admin") : (meta?.category || "Other");
      const helpTier = meta?.helpTier || "normal";

      if (hideFromHelp) continue;
      if (admin && !includeAdmin) continue;

      // Same rule: Games category shows only primary commands
      if (String(cat).toLowerCase() === "games") {
        if (helpTier !== "primary") continue;
      }

      if (name === "events") continue;
      const line = `/${name} — ${desc}`;
      pushLine(cat, line);
    }

    // -------------------------
    // Finalize per-category lines:
    // - sort user lines
    // - then "Admin:" + sorted admin lines (only if includeAdmin)
    // -------------------------
    const sorted = Array.from(byCat.values())
      .map((bucket) => ({
        category: bucket.category,
        lines: (bucket.userLines || []).slice().sort(),
      }))
      .sort((a, b) => {
        const aIsAdmin = String(a.category || "").toLowerCase() === "admin";
        const bIsAdmin = String(b.category || "").toLowerCase() === "admin";
        if (aIsAdmin && !bIsAdmin) return 1;
        if (!aIsAdmin && bIsAdmin) return -1;
        return String(a.category || "").localeCompare(String(b.category || ""));
      });

    return sorted;
  }

  /* ------------------------------ Module wiring ------------------------------ */

  // Admin/privileged: show command collision policy for THIS guild
  register(
    "!cmdpolicy",
    async ({ message }) => {
      if (!message.guildId) return;
      if (!isAdminOrPrivileged(message)) return;

      const gid = String(message.guildId);
      const policy = COMMAND_EXPOSURE_BY_GUILD[gid];

      if (!policy || Object.keys(policy).length === 0) {
        await message.reply(
          `**Command Policy**\n` +
            `Guild: ${gid}\n` +
            `No overrides set.\n` +
            `Default exposure: **${DEFAULT_EXPOSURE}**`
        );
        return;
      }

      const lines = Object.entries(policy)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([logicalId, exp]) => `• \`${logicalId}\` → **${exp}**`);

      await message.reply(
        `**Command Policy**\n` +
          `Guild: ${gid}\n` +
          `Default: **${DEFAULT_EXPOSURE}**\n\n` +
          lines.join("\n")
      );
    },
    "!cmdpolicy — show per-guild command exposure overrides (admin/privileged)",
    { admin: true, hideFromHelp: true, category: "Info" }
  );

  // Trading now registers everywhere; policy controls off/q/bang per guild.
  registerTrades(withCategory(register, "Trading"));

  registerTools(withCategory(register, "Tools"));
  registerVerification(withCategory(register, "Info"));
  registerRpg(withCategory(register, "Rpg"));
  registerContests(withCategory(register, "Contests"));
  registerGames(withCategory(register, "Games"));
  registerToybox(withCategory(register, "Fun"));
  // Register helpbox last so static category choices include all modules.
  registerInfo(withCategory(register, "Info"), { helpModel });

  /* ------------------------------- dispatchers ------------------------------ */

  function bangDispatchResult({
    ok = false,
    reason = "unknown",
    cmd = null,
    entry = null,
    dryRun = false,
    executed = false,
    error = null,
    details = {},
  } = {}) {
    const normalizedCmd = cmd ? String(cmd).toLowerCase() : null;
    const canonicalCmd = entry?.canonicalName || entry?.name || normalizedCmd;
    return {
      ok: Boolean(ok),
      reason: String(reason || (ok ? "ok" : "error")),
      dryRun: Boolean(dryRun),
      executed: Boolean(executed),
      cmd: normalizedCmd,
      canonicalCmd,
      exposeLogicalId: entry?.exposeMeta?.logicalId || null,
      error: error ? logger.serializeError(error) : null,
      ...details,
    };
  }

  function preflightBangCommand(message, cmd, entry) {
    if (!entry?.handler) {
      return { ok: false, reason: "unknown_command", silent: true };
    }

    const isBangPrefix = String(cmd || "").startsWith("!");
    const logicalId = entry?.exposeMeta?.logicalId || null;
    const guildId = message?.guildId || null;

    if (logicalId && guildId) {
      const exp = exposureFor(guildId, logicalId);
      if (exp === "off") {
        return {
          ok: false,
          reason: "exposure_off",
          logicalId,
          exposure: exp,
          silent: true,
        };
      }

      if ((isBangPrefix && exp !== "bang") || (!isBangPrefix && exp !== "q")) {
        return {
          ok: false,
          reason: "wrong_prefix",
          logicalId,
          exposure: exp,
          silent: true,
        };
      }

      const gate = allowedInChannel(message, logicalId);
      if (!gate.ok) {
        return {
          ok: false,
          reason: "channel_blocked",
          logicalId,
          exposure: exp,
          silent: Boolean(gate.silent),
          notifyText: gate.silent ? null : "This command isn’t allowed in this channel.",
        };
      }

      return {
        ok: true,
        logicalId,
        exposure: exp,
      };
    }

    if (isBangPrefix && !logicalId) {
      const base = String(cmd).slice(1);
      if (guildId && exposureFor(guildId, base) === "off") {
        return {
          ok: false,
          reason: "exposure_off",
          exposure: "off",
          silent: false,
          notifyText: "This command isn’t allowed in this server.",
        };
      }
    }

    return { ok: true, logicalId, exposure: null };
  }

  function parseAprilFoolsBypassContent(content, message) {
    if (!isAprilFoolsActive()) return null;

    let body = null;
    if (content.startsWith("!?")) body = content.slice(2);
    else if (content.startsWith("?!")) body = content.slice(2);
    else if (content.startsWith("!!!")) body = content.slice(3);
    if (body == null) return null;

    const spaceIdx = body.search(/\s/);
    const bareCmd = (spaceIdx === -1 ? body : body.slice(0, spaceIdx)).toLowerCase();
    const rest = spaceIdx === -1 ? "" : body.slice(spaceIdx + 1);
    if (!bareCmd) return null;

    const bangCmd = `!${bareCmd}`;
    const qCmd = `?${bareCmd}`;
    const candidates = [
      { cmd: bangCmd, entry: bang.get(bangCmd) || null },
      { cmd: qCmd, entry: bang.get(qCmd) || null },
    ];

    for (const candidate of candidates) {
      if (!candidate.entry?.handler) continue;
      const preflight = preflightBangCommand(message, candidate.cmd, candidate.entry);
      if (preflight.ok) {
        return {
          isBypass: true,
          cmd: candidate.cmd,
          rest,
          entry: candidate.entry,
        };
      }
    }

    const fallback = candidates.find((candidate) => candidate.entry?.handler) || null;
    if (!fallback) return null;
    return {
      isBypass: true,
      cmd: fallback.cmd,
      rest,
      entry: fallback.entry,
    };
  }

  function parseMessageCommand(message) {
    const raw = message.content ?? "";
    const content = raw.trim();
    const isDevPrefix = content.startsWith("!!") || content.startsWith("??");
    const isDevEnv = String(process.env.ENV || "").toLowerCase() === "dev";
    const aprilFoolsBypass = parseAprilFoolsBypassContent(content, message);
    let isBang = content.startsWith("!");
    let isQ = content.startsWith("?");
    let cmd = null;
    let rest = "";
    let entry = null;

    if (aprilFoolsBypass) {
      isBang = aprilFoolsBypass.cmd.startsWith("!");
      isQ = aprilFoolsBypass.cmd.startsWith("?");
      cmd = aprilFoolsBypass.cmd;
      rest = aprilFoolsBypass.rest;
      entry = aprilFoolsBypass.entry;
    } else if (isDevPrefix) {
      if (isDevEnv) {
        const devContent = content.slice(1);
        isBang = devContent.startsWith("!");
        isQ = devContent.startsWith("?");
        const spaceIdx = devContent.search(/\s/);
        cmd = (spaceIdx === -1 ? devContent : devContent.slice(0, spaceIdx)).toLowerCase();
        rest = spaceIdx === -1 ? "" : devContent.slice(spaceIdx + 1);
        entry = bang.get(cmd);
      } else {
        isBang = false;
        isQ = false;
      }
    } else if (isBang || isQ) {
      const spaceIdx = content.search(/\s/);
      cmd = (spaceIdx === -1 ? content : content.slice(0, spaceIdx)).toLowerCase();
      rest = spaceIdx === -1 ? "" : content.slice(spaceIdx + 1);
      entry = bang.get(cmd);
    }

    // !lb shares the existing RPG leaderboard command. Resolve the public wallet
    // and activity shortcuts before preflight so they retain their own access rules.
    if (cmd === "!lb" && entry?.canonicalName === "!leaderboard") {
      const args = rest.trim();
      const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(args);
      let source = match?.[1].toLowerCase();
      if (source === "count") source = "yap";
      let target = null;
      let targetRest = args;
      if (/^\d+$/.test(args)) {
        target = "!walletleaderboard";
      } else if (source === "points") {
        target = "!walletleaderboard";
        targetRest = match[2] || "";
      } else if (["trivia", "pokeword", "loot", "yap"].includes(source)) {
        target = `!${source}`;
        targetRest = `lb${match[2] ? ` ${match[2]}` : ""}`;
      }
      if (target) {
        cmd = target;
        rest = targetRest;
        entry = bang.get(target);
      }
    }

    // Opt-in meme commands match the first word of the original message, even
    // with attached punctuation. An exact registered command takes precedence.
    if (entry?.matchInitialWord || (!entry && isBang)) {
      const word = raw.match(/^![\p{L}\p{M}\p{N}\p{Pc}]+/u)?.[0];
      const candidate = word && bang.get(word.toLowerCase());
      entry = candidate?.matchInitialWord ? candidate : null;
      if (entry) {
        cmd = word.toLowerCase();
        rest = raw.slice(word.length).trimStart();
      }
    }

    return { isBang, isQ, cmd, rest, entry, aprilFoolsBypass: Boolean(aprilFoolsBypass) };
  }

  function canBypassChannelAllowlist(message) {
    if (!message?.guild || message.author?.bot || !isAdminOrPrivileged(message)) return false;
    const { cmd, entry } = parseMessageCommand(message);
    return Boolean(entry?.allowOutsideAllowedChannels && preflightBangCommand(message, cmd, entry).ok);
  }

  async function dispatchMessage(message, { skipMessageHooks = false } = {}) {
    const dryRun = Boolean(message?.__dryRun || message?.__preflightOnly);
    const { isBang, isQ, cmd, rest, entry, aprilFoolsBypass } = parseMessageCommand(message);

    // Passive listeners run for ALL messages (not just !/? commands)
    if (!dryRun && !skipMessageHooks) {
      await dispatchMessageHooks(message, {
        isCommand: Boolean(entry?.handler),
        commandName: entry?.handler ? cmd : null,
      });
    }

    if (!isBang && !isQ) {
      return bangDispatchResult({
        ok: false,
        reason: "not_command",
        cmd,
        entry,
        dryRun,
        executed: false,
      });
    }
    if (!entry?.handler) {
      return bangDispatchResult({
        ok: false,
        reason: "unknown_command",
        cmd,
        entry,
        dryRun,
        executed: false,
        details: { silent: true },
      });
    }

    const preflight = preflightBangCommand(message, cmd, entry);
    if (!preflight.ok) {
      if (!dryRun && preflight.notifyText && typeof message.reply === "function") {
        await message.reply(preflight.notifyText);
      }
      return bangDispatchResult({
        ok: false,
        reason: preflight.reason,
        cmd,
        entry,
        dryRun,
        executed: false,
        details: preflight,
      });
    }

    if (dryRun) {
      return bangDispatchResult({
        ok: true,
        reason: "dry_run_ok",
        cmd,
        entry,
        dryRun: true,
        executed: false,
        details: preflight,
      });
    }

    const startedAt = Date.now();

    try {
      await entry.handler({ message, cmd, rest, aprilFoolsBypass: Boolean(aprilFoolsBypass) });
      void metrics.increment("command.invoked", {
        type: "bang",
        cmd,
        status: "ok",
      });
      void metrics.increment("command.latency", {
        type: "bang",
        cmd,
        bucket: latencyBucket(Date.now() - startedAt),
      });
      logger.info("command.bang.ok", {
        cmd,
        guildId: message.guildId || null,
        channelId: message.channelId || null,
        userId: message.author?.id || null,
        durationMs: Date.now() - startedAt,
      });
      return bangDispatchResult({
        ok: true,
        reason: "ok",
        cmd,
        entry,
        dryRun: false,
        executed: true,
        details: preflight,
      });
    } catch (err) {
      void metrics.increment("command.invoked", {
        type: "bang",
        cmd,
        status: "error",
      });
      void metrics.increment("command.latency", {
        type: "bang",
        cmd,
        bucket: latencyBucket(Date.now() - startedAt),
      });
      logger.error("command.bang.error", {
        cmd,
        guildId: message.guildId || null,
        channelId: message.channelId || null,
        userId: message.author?.id || null,
        durationMs: Date.now() - startedAt,
        error: logger.serializeError(err),
      });
      return bangDispatchResult({
        ok: false,
        reason: "handler_error",
        cmd,
        entry,
        dryRun: false,
        executed: true,
        error: err,
        details: preflight,
      });
    }
  }

  async function dispatchInteraction(interaction) {
    if (interaction.isAutocomplete?.()) {
      const key = String(interaction.commandName).toLowerCase();
      const entry = slash.get(key);
      if (!entry?.autocomplete) return;
      if (interaction.guildId && slashExposureFor(interaction.guildId, key) === "off") {
        await interaction.respond([]);
        return;
      }
      const startedAt = Date.now();
      try {
        await entry.autocomplete({ interaction });
        void metrics.increment("command.invoked", {
          type: "autocomplete",
          cmd: key,
          status: "ok",
        });
        void metrics.increment("command.latency", {
          type: "autocomplete",
          cmd: key,
          bucket: latencyBucket(Date.now() - startedAt),
        });
        logger.info("command.autocomplete.ok", {
          cmd: key,
          guildId: interaction.guildId || null,
          channelId: interaction.channelId || null,
          userId: interaction.user?.id || null,
          durationMs: Date.now() - startedAt,
        });
      } catch (err) {
        void metrics.increment("command.invoked", {
          type: "autocomplete",
          cmd: key,
          status: "error",
        });
        void metrics.increment("command.latency", {
          type: "autocomplete",
          cmd: key,
          bucket: latencyBucket(Date.now() - startedAt),
        });
        logger.error("command.autocomplete.error", {
          cmd: key,
          guildId: interaction.guildId || null,
          channelId: interaction.channelId || null,
          userId: interaction.user?.id || null,
          durationMs: Date.now() - startedAt,
          error: logger.serializeError(err),
        });
      }
      return;
    }

    // Slash commands
    if (interaction.isChatInputCommand?.()) {
      const key = String(interaction.commandName).toLowerCase();
      const entry = slash.get(key);
      if (!entry?.handler) return;
      if (interaction.guildId && slashExposureFor(interaction.guildId, key) === "off") {
        await interaction.reply({
          content: "This command isn’t allowed in this server.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const startedAt = Date.now();
      try {
        await entry.handler({ interaction });
        void metrics.increment("command.invoked", {
          type: "slash",
          cmd: key,
          status: "ok",
        });
        void metrics.increment("command.latency", {
          type: "slash",
          cmd: key,
          bucket: latencyBucket(Date.now() - startedAt),
        });
        logger.info("command.slash.ok", {
          cmd: key,
          guildId: interaction.guildId || null,
          channelId: interaction.channelId || null,
          userId: interaction.user?.id || null,
          durationMs: Date.now() - startedAt,
        });
      } catch (err) {
        void metrics.increment("command.invoked", {
          type: "slash",
          cmd: key,
          status: "error",
        });
        void metrics.increment("command.latency", {
          type: "slash",
          cmd: key,
          bucket: latencyBucket(Date.now() - startedAt),
        });
        logger.error("command.slash.error", {
          cmd: key,
          guildId: interaction.guildId || null,
          channelId: interaction.channelId || null,
          userId: interaction.user?.id || null,
          durationMs: Date.now() - startedAt,
          error: logger.serializeError(err),
        });
      }
      return;
    }

    // Modal submits route by customId prefix
    if (interaction.isModalSubmit?.()) {
      const customId = interaction.customId ? String(interaction.customId) : "";
      if (!customId) return;

      const match = components.find((c) => customId.startsWith(c.prefix));
      if (match?.handler) {
        const startedAt = Date.now();
        try {
          await match.handler({ interaction });
          void metrics.increment("command.invoked", {
            type: "modal",
            cmd: match.prefix,
            status: "ok",
          });
          void metrics.increment("command.latency", {
            type: "modal",
            cmd: match.prefix,
            bucket: latencyBucket(Date.now() - startedAt),
          });
          logger.info("command.modal.ok", {
            prefix: match.prefix,
            guildId: interaction.guildId || null,
            channelId: interaction.channelId || null,
            userId: interaction.user?.id || null,
            durationMs: Date.now() - startedAt,
          });
        } catch (err) {
          void metrics.increment("command.invoked", {
            type: "modal",
            cmd: match.prefix,
            status: "error",
          });
          void metrics.increment("command.latency", {
            type: "modal",
            cmd: match.prefix,
            bucket: latencyBucket(Date.now() - startedAt),
          });
          logger.error("command.modal.error", {
            prefix: match.prefix,
            guildId: interaction.guildId || null,
            channelId: interaction.channelId || null,
            userId: interaction.user?.id || null,
            durationMs: Date.now() - startedAt,
            error: logger.serializeError(err),
          });
        }
      }
      return;
    }

    // Components
    const customId = interaction.customId ? String(interaction.customId) : "";
    if (customId) {
      // Special-case rarity "did you mean" buttons.
      if (customId.startsWith("rarity_retry:")) {
        try {
          const rerun = await handleRarityInteraction(interaction);
          if (rerun && rerun.cmd) {
            const entry = bang.get(String(rerun.cmd).toLowerCase());
            if (entry?.handler) {
              const messageLike = {
                guild: interaction.guild,
                guildId: interaction.guildId,
                channel: interaction.channel,
                channelId: interaction.channelId,
                author: interaction.user,
                member: interaction.member,
                reply: (payload) => interaction.followUp(payload),
              };

              await entry.handler({
                message: messageLike,
                cmd: rerun.cmd,
                rest: rerun.rest ?? ""
              });
            }
          }
          return;
        } catch (err) {
          console.error("[COMMANDS] rarity retry handler error:", err);
        }
      }

      // Special-case leaderboard "did you mean" buttons.
      if (customId.startsWith("lb_retry:")) {
        try {
          const rerun = await handleLeaderboardInteraction(interaction);
          if (rerun && rerun.cmd) {
            const entry = bang.get(String(rerun.cmd).toLowerCase());
            if (entry?.handler) {
              const messageLike = {
                guild: interaction.guild,
                guildId: interaction.guildId,
                channel: interaction.channel,
                channelId: interaction.channelId,
                author: interaction.user,
                member: interaction.member,
                reply: (payload) => interaction.followUp(payload),
              };

              await entry.handler({
                message: messageLike,
                cmd: rerun.cmd,
                rest: rerun.rest ?? "",
              });
            }
          }
          return;
        } catch (err) {
          console.error("[COMMANDS] leaderboard retry handler error:", err);
        }
      }

      // Special-case pokedex "did you mean" buttons.
      if (customId.startsWith("pokedex_retry:")) {
        try {
          const rerun = await handlePokedexInteraction(interaction);
          if (rerun && rerun.cmd) {
            const entry = bang.get(String(rerun.cmd).toLowerCase());
            if (entry?.handler) {
              const messageLike = {
                guild: interaction.guild,
                guildId: interaction.guildId,
                channel: interaction.channel,
                channelId: interaction.channelId,
                author: interaction.user,
                member: interaction.member,
                reply: (payload) => interaction.followUp(payload),
              };

              await entry.handler({
                message: messageLike,
                cmd: rerun.cmd,
                rest: rerun.rest ?? "",
              });
            }
          }
          return;
        } catch (err) {
          console.error("[COMMANDS] pokedex retry handler error:", err);
        }
      }

      // Special-case rpginfo "did you mean" buttons.
      if (customId.startsWith("rpginfo_retry:")) {
        try {
          const rerun = await handleRpgInfoInteraction(interaction);
          if (rerun && rerun.cmd) {
            const entry = bang.get(String(rerun.cmd).toLowerCase());
            if (entry?.handler) {
              const messageLike = {
                guild: interaction.guild,
                guildId: interaction.guildId,
                channel: interaction.channel,
                channelId: interaction.channelId,
                author: interaction.user,
                member: interaction.member,
                reply: (payload) => interaction.followUp(payload),
              };

              await entry.handler({
                message: messageLike,
                cmd: rerun.cmd,
                rest: rerun.rest ?? "",
              });
            }
          }
          return;
        } catch (err) {
          console.error("[COMMANDS] rpginfo retry handler error:", err);
        }
      }

      const match = components.find((c) => customId.startsWith(c.prefix));
      if (match?.handler) {
        const startedAt = Date.now();
        try {
          await match.handler({ interaction });
          void metrics.increment("command.invoked", {
            type: "component",
            cmd: match.prefix,
            status: "ok",
          });
          void metrics.increment("command.latency", {
            type: "component",
            cmd: match.prefix,
            bucket: latencyBucket(Date.now() - startedAt),
          });
          logger.info("command.component.ok", {
            prefix: match.prefix,
            guildId: interaction.guildId || null,
            channelId: interaction.channelId || null,
            userId: interaction.user?.id || null,
            durationMs: Date.now() - startedAt,
          });
        } catch (err) {
          void metrics.increment("command.invoked", {
            type: "component",
            cmd: match.prefix,
            status: "error",
          });
          void metrics.increment("command.latency", {
            type: "component",
            cmd: match.prefix,
            bucket: latencyBucket(Date.now() - startedAt),
          });
          logger.error("command.component.error", {
            prefix: match.prefix,
            guildId: interaction.guildId || null,
            channelId: interaction.channelId || null,
            userId: interaction.user?.id || null,
            durationMs: Date.now() - startedAt,
            error: logger.serializeError(err),
          });
        }
      }
    }
  }

  /* ------------------------------ slash syncing ------------------------------ */

  function slashDefs() {
    return [...slash.values()]
      .map((x) => x.def)
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }

  async function syncSlashCommands({ token, appId, guildId = null }) {
    const rest = new REST({ version: "10" }).setToken(token);
    const body = slashDefs();

    if (guildId) {
      await rest.put(Routes.applicationGuildCommands(appId, guildId), { body });
    } else {
      await rest.put(Routes.applicationCommands(appId), { body });
    }
  }

  return {
    dispatchMessage,
    canBypassChannelAllowlist,
    dispatchMessageHooks,
    dispatchInteraction,

    listBang: () =>
      [...bang.entries()]
        .filter(([, v]) => v?.canonical)
        .map(([k]) => k)
        .sort(),
    listSlash: () => [...slash.keys()].sort(),

    helpModel,

    slashDefs,
    syncSlashCommands
  };
}
