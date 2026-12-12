// calculator.js

import fs from "fs/promises";
import path from "path";
import { ButtonStyle, escapeMarkdown } from "discord.js";
import { buildInfoReplies, buildInfoReply } from "../shared/info_embed.js";

async function replyInfo(message, options) {
  for (const payload of buildInfoReplies(options)) await message.reply(payload);
}

function parseNum(raw) {
  // Accept: "123", "1,234", "42.5", "42_500", "  100162  "
  const s = String(raw ?? "")
    .trim()
    .replace(/[, _]/g, ""); // remove commas, spaces, underscores
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function formatInt(n) {
  const x = Math.round(n);
  return x.toLocaleString("en-US");
}

function toBillions(exp) {
  return exp / 1e9;
}

function formatBillionsFromExp(exp) {
  return `${toBillions(exp).toFixed(2)} bil`;
}

function formatBillions(bil) {
  return `${bil.toFixed(2)} bil`;
}

function levelToExp(level) {
  // Exp = Level^3 + 1
  return Math.pow(level, 3) + 1;
}

function expToLevel(exp) {
  // Inverse-ish of Exp = L^3 + 1:
  // Return largest integer L such that L^3 + 1 <= exp
  if (exp < 1) return 0;
  const t = exp - 1;
  const approx = Math.cbrt(t);
  let L = Math.floor(approx);

  // Correct for floating error / non-perfect cubes
  while (levelToExp(L + 1) <= exp) L++;
  while (L > 0 && levelToExp(L) > exp) L--;

  return L;
}

function fromBillions(bil) {
  return bil * 1e9;
}

const TRAINERS_PATH = path.resolve("data", "training_gyms.json");
let trainerTableCache = null;

async function loadTrainerTable() {
  if (trainerTableCache) return trainerTableCache;
  const raw = await fs.readFile(TRAINERS_PATH, "utf8");
  const parsed = JSON.parse(raw);
  const data = Array.isArray(parsed?.data) ? parsed.data : [];
  const tableData = data
    .map((row) => ({
      name: String(row?.name ?? "").trim(),
      number: Number(row?.number),
      expDay: Number(row?.expDay),
      expNight: Number(row?.expNight),
    }))
    .filter(
      (row) =>
        row.name &&
        Number.isFinite(row.number) &&
        Number.isFinite(row.expDay) &&
        Number.isFinite(row.expNight)
    );
  if (!tableData.length) {
    throw new Error("trainer table is empty");
  }
  trainerTableCache = { data: tableData };
  return trainerTableCache;
}

function setTrainerTable(table) {
  trainerTableCache = table;
}

function isTppcDaytime(now = new Date()) {
  const easternTime = now.toLocaleString("en-US", { timeZone: "America/New_York" });
  const easternDate = new Date(easternTime);
  const hour = easternDate.getHours();
  return hour >= 6 && hour < 18;
}

function findOptimalTrainers(currentExp, desiredExp, table, useExpNight = false, highestGym = null) {
  const expKey = useExpNight ? "expNight" : "expDay";
  const gap = desiredExp - currentExp;
  const candidates = table.data
    .filter((row) => Number(row[expKey]) <= gap)
    .sort((a, b) => Number(b[expKey]) - Number(a[expKey]));

  if (highestGym) {
    const idx = candidates.findIndex((row) => Number(row.number) === Number(highestGym));
    if (idx > 0) {
      candidates.splice(0, idx);
    }
  }

  let remainingExp = gap;
  let runningExp = currentExp;
  const plan = [];

  for (const row of candidates) {
    const expGain = Number(row[expKey]);
    const numBattles = Math.floor(remainingExp / expGain);
    if (numBattles <= 0) continue;
    remainingExp -= numBattles * expGain;
    runningExp += numBattles * expGain;
    plan.push({
      name: row.name,
      number: row.number,
      expGain,
      numBattles,
      expAfter: runningExp,
    });
    if (remainingExp <= 0) break;
  }

  return { plan, remainingExp, finalExp: runningExp };
}

function formatPerfPlan({ currentExp, desiredExp, useExpNight, plan }) {
  const gap = desiredExp - currentExp;
  const timeLabel = useExpNight ? "NIGHT" : "DAY";
  return {
    title: "📈 Perfect EXP plan",
    description: `TPPC **${timeLabel}** · Battles × EXP per battle → EXP after`,
    fields: [
      { name: "Current EXP", value: formatInt(currentExp), inline: true },
      { name: "Target EXP", value: formatInt(desiredExp), inline: true },
      { name: "EXP to gain", value: formatInt(gap), inline: true },
      ...plan.map((entry, index) => ({
        name: `Step ${index + 1}`,
        value: `${escapeMarkdown(entry.name)} (RPG ID: ${entry.number})\n` +
          `**${formatInt(entry.numBattles)}** × ${formatInt(entry.expGain)} → ${formatInt(entry.expAfter)}`
      })),
      {
        name: "Before you train",
        value: "Calculator data is pulled from the TPPC Wiki and can drift. Test unfamiliar trainers with a dummy battle before committing EXP.\n" +
          "Update 5/14/23: Some listed trainers gave less EXP than expected; if unsure, fight a few Blisseys first and recalc.",
      },
    ],
  };
}

// ---- Selling math (from sell_guide) ----
// TotalExp(L) = L^3 + 1
// MarketPrice(L) = 10 * TotalExp(L) = 10*(L^3 + 1)
//
// Buyer pays:
//   - no PP: MarketPrice(L)
//   - PP: floor(MarketPrice(L) * 2/3)
//
// Seller receives (independent of PP):
//   - floor(MarketPrice(L) / 2)

function marketPriceAtLevel(level) {
  return 10 * levelToExp(level);
}

function buyerPaysAtLevel(level, ppEnabled) {
  const mp = marketPriceAtLevel(level);
  return ppEnabled ? Math.floor((mp * 2) / 3) : mp;
}

function sellerGetsAtLevel(level) {
  const mp = marketPriceAtLevel(level);
  return Math.floor(mp / 2);
}

// Find minimum integer L such that f(L) >= target, where f(L) is monotonic increasing.
function minLevelForTarget(target, f) {
  if (!Number.isFinite(target) || target <= 0) return null;

  let lo = 1;
  let hi = 1;

  // Expand hi until it satisfies.
  while (f(hi) < target) {
    hi *= 2;
    // Prevent infinite loops on weird input
    if (hi > 50_000_000) return null;
  }

  // Binary search for minimum satisfying level.
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (f(mid) >= target) hi = mid;
    else lo = mid + 1;
  }

  return lo;
}

// NEW: Find maximum integer L such that f(L) <= budget (monotonic f).
// We do this by finding the first L where f(L) > budget, then subtract 1.
// Since f(L) is integer-valued here, "f(L) > budget" == "f(L) >= budget + 1".
function maxLevelForBudget(budget, f) {
  if (!Number.isFinite(budget) || budget <= 0) return null;

  // If even level 1 is too expensive, max affordable is 0.
  if (f(1) > budget) return 0;

  const firstTooExpensive = minLevelForTarget(budget + 1, f);
  if (firstTooExpensive === null) return null;

  return Math.max(0, firstTooExpensive - 1);
}

function levelForBuyerPays(budget, ppEnabled) {
  return maxLevelForBudget(budget, (L) => buyerPaysAtLevel(L, ppEnabled));
}

function levelForSellerGets(budget) {
  // Match buy/buym semantics: max level whose seller payout is <= budget.
  return maxLevelForBudget(budget, (L) => sellerGetsAtLevel(L));
}

export const __testables = {
  parseNum,
  formatInt,
  levelToExp,
  expToLevel,
  isTppcDaytime,
  findOptimalTrainers,
  loadTrainerTable,
  setTrainerTable,
  marketPriceAtLevel,
  buyerPaysAtLevel,
  sellerGetsAtLevel,
  minLevelForTarget,
  maxLevelForBudget,
  levelForBuyerPays,
  levelForSellerGets,
};

const AFFORDABILITY_NOTE =
  "Prices are based on actual EXP, not just the displayed level. A Pokémon with higher EXP may cost more even if it shows the same level.";

const HELP_PREFIX = "calc_help:";

function calculatorHelpManual() {
  return {
    title: "🧮 Calculator · Manual",
    description: "Use `!calc <function> <inputs>`. Commas and underscores in numbers are accepted.",
    fields: [
      {
        name: "Convert levels and EXP",
        value: [
          "• `l2e <level>` — Level → EXP (`EXP = Level^3 + 1`)",
          "• `l2eb <level>` — Level → EXP in billions",
          "• `e2l <exp>` — EXP → level",
          "• `eb2l <exp_in_billions>` — EXP in billions → level",
        ].join("\n"),
      },
      {
        name: "Add or compare",
        value: [
          "• `la <lvl...>` — Sum levels' EXP → level",
          "• `ea <exp...>` — Sum EXP → level",
          "• `eba <exp_bil...>` — Sum EXP in billions → level",
          "• `ld <lvl1> <lvl2>` — EXP difference between levels → level",
        ].join("\n"),
      },
      {
        name: "Perfect EXP",
        value: "• `perf <current_exp> <desired_exp> [highest_gym_id]` — Trainer plan using TPPC day/night EXP",
      },
      {
        name: "Buy or sell",
        value: [
          "• `buy <money>` / `buym <money_millions>` — Maximum affordable level for a buyer's budget",
          "• `sell <money>` / `sellm <money_millions>` — Maximum level within a seller's payout limit",
          "Both show PP no/yes. Seller payouts are independent of PP.",
        ].join("\n"),
      },
    ],
  };
}

function calculatorHelpExamples() {
  return {
    title: "🧮 Calculator · Examples",
    description: "Copy a command below and replace its numbers with your own.",
    fields: [
      {
        name: "Convert levels and EXP",
        value: [
          "`!calc l2e 125` · `!calc l2eb 3500`",
          "`!calc e2l 100,162` · `!calc eb2l 42.5`",
        ].join("\n"),
      },
      {
        name: "Add or compare",
        value: [
          "`!calc la 100 200 300` · `!calc ld 1500 1200`",
          "`!calc ea 100000 200000 300000`",
          "`!calc eba 42.5 10 1.25`",
        ].join("\n"),
      },
      {
        name: "Perfect EXP",
        value: "`!calc perf 100000 120000`",
      },
      {
        name: "Buy or sell",
        value: [
          "`!calc buy 500000000` · `!calc buym 500`",
          "`!calc sell 250000000` · `!calc sellm 250`",
        ].join("\n"),
      },
    ],
  };
}

function calculatorHelpPanel(ownerId, tab = "manual") {
  const reply = buildInfoReply({
    ...(tab === "examples" ? calculatorHelpExamples() : calculatorHelpManual()),
    footer: "Select a tab to browse. Other members get their own panel.",
  });
  return {
    ...reply,
    components: [{
      type: 1,
      components: ["manual", "examples"].map((key) => ({
        type: 2,
        custom_id: `${HELP_PREFIX}${ownerId}:${key}`,
        label: key === "manual" ? "Manual" : "Examples",
        style: key === tab ? ButtonStyle.Primary : ButtonStyle.Secondary,
      })),
    }],
  };
}

export function registerCalculator(register) {
  // One-line help for !help list:
  const helpOneLiner =
    "!calc — useful calculator functions for summing or converting levels or exp. For more info, type `!calc help`";

  async function handleCalc(message, rest) {
    const parts = rest.trim().split(/\s+/).filter(Boolean);

    if (parts.length === 0) {
      await replyInfo(message, {
        title: "🧮 Calculator",
        description: "Use `!calc <function> <inputs>`. Run `!calc help` for functions and examples.",
      });
      return;
    }

    const fn = parts[0].toLowerCase();
    const args = parts.slice(1);

    if (fn === "help") {
      await message.reply(calculatorHelpPanel(message.author.id));
      return;
    }

    const parseList = () => {
      if (args.length === 0) return null;
      const nums = [];
      for (const a of args) {
        const n = parseNum(a);
        if (n === null) return null;
        nums.push(n);
      }
      return nums;
    };

    const one = () => (args.length === 1 ? parseNum(args[0]) : null);

    // l2e / l2eb
    if (fn === "l2e" || fn === "l2eb") {
      const lvlRaw = one();
      if (lvlRaw === null) return;

      const lvl = Math.floor(lvlRaw);
      if (!Number.isFinite(lvl) || lvl < 0) return;

      const exp = levelToExp(lvl);
      await replyInfo(message, {
        title: "🧮 Level to EXP",
        fields: [
          { name: "Level", value: formatInt(lvl), inline: true },
          { name: "EXP", value: `**${fn === "l2eb" ? formatBillionsFromExp(exp) : formatInt(exp)}**`, inline: true },
        ],
        footer: "EXP = Level³ + 1",
      });
      return;
    }

    // e2l / eb2l
    if (fn === "e2l" || fn === "eb2l") {
      const expRaw = one();
      if (expRaw === null) return;

      const exp = fn === "eb2l" ? fromBillions(expRaw) : expRaw;
      if (!Number.isFinite(exp) || exp < 0) return;

      const lvl = expToLevel(exp);
      await replyInfo(message, {
        title: "🧮 EXP to level",
        fields: [
          { name: "EXP", value: fn === "eb2l" ? formatBillions(expRaw) : formatInt(exp), inline: true },
          { name: "Level", value: `**${formatInt(lvl)}**`, inline: true },
        ],
        footer: "Largest whole level covered by this EXP",
      });
      return;
    }

    // perf: perfect exp trainer plan
    if (fn === "perf") {
      const usageMessage =
        "Usage: `!calc perf <current_exp> <desired_exp> [highest_gym_id]` or visit https://darknesspwnsu.github.io/tppc-tools/tools/perfect-exp";
      if (args.length < 2 || args.length > 3) {
        await message.reply(usageMessage);
        return;
      }

      const currentRaw = parseNum(args[0]);
      const desiredRaw = parseNum(args[1]);
      const highestGymRaw = args.length === 3 ? parseNum(args[2]) : null;
      if (currentRaw === null || desiredRaw === null) {
        await message.reply(usageMessage);
        return;
      }

      const currentExp = Math.floor(currentRaw);
      const desiredExp = Math.floor(desiredRaw);
      const highestGym =
        highestGymRaw === null ? null : Math.max(0, Math.floor(highestGymRaw));
      if (!Number.isFinite(currentExp) || !Number.isFinite(desiredExp)) return;
      if (desiredExp <= currentExp) {
        await message.reply("Desired exp must be greater than current exp.");
        return;
      }
      if (highestGymRaw !== null && (!Number.isFinite(highestGym) || highestGym <= 0)) {
        await message.reply(usageMessage);
        return;
      }

      let table;
      try {
        table = await loadTrainerTable();
      } catch (err) {
        await message.reply("❌ Trainer data is unavailable right now.");
        return;
      }

      const useExpNight = !isTppcDaytime();
      const { plan } = findOptimalTrainers(
        currentExp,
        desiredExp,
        table,
        useExpNight,
        highestGym
      );
      if (!plan.length) {
        await message.reply("❌ No valid trainer plan found for that exp range.");
        return;
      }

      await replyInfo(message,
        formatPerfPlan({
          currentExp,
          desiredExp,
          useExpNight,
          plan,
        })
      );
      return;
    }

    // buy / buym (buyer pays -> level)
    if (fn === "buy" || fn === "buym") {
      const moneyRaw = one();
      if (moneyRaw === null) return;

      const budget = fn === "buym" ? moneyRaw * 1_000_000 : moneyRaw;
      if (!Number.isFinite(budget) || budget <= 0) return;

      const lvlNo = levelForBuyerPays(budget, false);
      const lvlYes = levelForBuyerPays(budget, true);

      if (lvlNo === null || lvlYes === null) return;

      await replyInfo(message, {
        title: "🧮 Maximum affordable level",
        description: `Buyer pays up to **$${formatInt(budget)}**.`,
        fields: [
          { name: "PP: no", value: `Level **${formatInt(lvlNo)}**`, inline: true },
          { name: "PP: yes", value: `Level **${formatInt(lvlYes)}**`, inline: true },
        ],
        footer: AFFORDABILITY_NOTE,
      });
      return;
    }

    // sell / sellm (seller receives -> level)
    if (fn === "sell" || fn === "sellm") {
      const moneyRaw = one();
      if (moneyRaw === null) return;

      const target = fn === "sellm" ? moneyRaw * 1_000_000 : moneyRaw;
      if (!Number.isFinite(target) || target <= 0) return;

      const lvl = levelForSellerGets(target);
      if (lvl === null) return;

      // Seller gets is independent of PP; show both for clarity, per your request.
      await replyInfo(message, {
        title: "🧮 Maximum level for seller payout",
        description: `Seller receives up to **$${formatInt(target)}**.\nSeller payouts are independent of PP.`,
        fields: [
          { name: "PP: no", value: `Level **${formatInt(lvl)}**`, inline: true },
          { name: "PP: yes", value: `Level **${formatInt(lvl)}**`, inline: true },
        ],
        footer: AFFORDABILITY_NOTE,
      });
      return;
    }

    // ld: level difference (absolute)
    if (fn === "ld") {
      if (args.length !== 2) return;

      const a = parseNum(args[0]);
      const b = parseNum(args[1]);
      if (a === null || b === null) return;

      const l1 = Math.floor(a);
      const l2 = Math.floor(b);
      if (!Number.isFinite(l1) || !Number.isFinite(l2) || l1 < 0 || l2 < 0) return;

      const exp1 = levelToExp(l1);
      const exp2 = levelToExp(l2);
      const diffExp = Math.abs(exp1 - exp2);
      const diffLvl = expToLevel(diffExp);

      await replyInfo(message, {
        title: "🧮 Level difference",
        description: `Level ${formatInt(l1)} ↔ Level ${formatInt(l2)}`,
        fields: [
          { name: "EXP difference", value: `${formatInt(diffExp)}\n${formatBillionsFromExp(diffExp)}`, inline: true },
          { name: "Equivalent level", value: `**${formatInt(diffLvl)}**`, inline: true },
        ],
      });
      return;
    }

    // la: sum exp(levels) -> level
    if (fn === "la") {
      const lvlsRaw = parseList();
      if (!lvlsRaw) return;

      const lvls = lvlsRaw.map((x) => Math.floor(x));
      if (lvls.some((x) => !Number.isFinite(x) || x < 0)) return;

      const totalExp = lvls.reduce((sum, L) => sum + levelToExp(L), 0);
      const totalLvl = expToLevel(totalExp);

      await replyInfo(message, {
        title: "🧮 Add levels",
        fields: [
          { name: "Combined level", value: `**${formatInt(totalLvl)}**`, inline: true },
          { name: "Total EXP", value: `${formatInt(totalExp)}\n${formatBillionsFromExp(totalExp)}`, inline: true },
          { name: "Input levels", value: lvls.map(formatInt).join(", ") },
        ],
      });
      return;
    }

    // ea / eba: sum exp -> level
    if (fn === "ea" || fn === "eba") {
      const expsRaw = parseList();
      if (!expsRaw) return;

      const exps = expsRaw.map((x) => (fn === "eba" ? fromBillions(x) : x));
      if (exps.some((x) => !Number.isFinite(x) || x < 0)) return;

      const totalExp = exps.reduce((sum, e) => sum + e, 0);
      const totalLvl = expToLevel(totalExp);

      const inputValues =
        fn === "eba"
          ? expsRaw.map(formatBillions).join(", ")
          : expsRaw.map(formatInt).join(", ");

      await replyInfo(message, {
        title: "🧮 Add EXP",
        fields: [
          { name: "Combined level", value: `**${formatInt(totalLvl)}**`, inline: true },
          { name: "Total EXP", value: `${formatInt(totalExp)}\n${formatBillionsFromExp(totalExp)}`, inline: true },
          { name: "Input EXP", value: inputValues },
        ],
      });
      return;
    }

    await message.reply("Unknown function. Try `!calc help`");
  }

  register(
    "!calculate",
    async ({ message, rest }) => handleCalc(message, rest),
    helpOneLiner,
    { aliases: ["!calc"] }
  );

  register(
    "!calculator",
    async ({ message, rest }) => {
      const arg = rest.trim().toLowerCase();
      if (!arg || arg === "help") {
        await message.reply(calculatorHelpPanel(message.author.id));
      }
    },
    ""
  );

  register.component(HELP_PREFIX, async ({ interaction }) => {
    const match = /^calc_help:(\d{1,32}):(manual|examples)$/.exec(interaction.customId || "");
    const callerId = interaction.user?.id;
    if (!match || !/^\d{1,32}$/.test(callerId || "")) {
      await interaction.reply({
        content: "This calculator help tab is unavailable. Run `!calc help`.",
        allowedMentions: { parse: [], repliedUser: false },
      });
      return;
    }
    const [, ownerId, tab] = match;
    const panel = calculatorHelpPanel(callerId, tab);
    if (ownerId === callerId) await interaction.update(panel);
    else await interaction.reply(panel);
  });
}
