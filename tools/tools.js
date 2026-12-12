// tools/tools.js
//
// Central registry for tools modules.
// Add new tools by importing + appending to TOOL_MODULES.

import { registerCalculator } from "./calculator.js";
import { registerRarity, registerLevel4Rarity, registerRarityScheduler } from "./rarity.js";
import { registerLinks } from "./links.js";
import { registerPromo, registerPromoScheduler } from "./promo.js";
import { registerReminders } from "./reminders.js";
import { registerMessageCounts } from "./message_counts.js";
import { registerMetricsExport, registerMetricsExportScheduler } from "./metrics_export.js";
import { registerSortbox } from "./sortbox.js";
import { registerThreadWatch, registerThreadWatchScheduler } from "./thread_watch.js";
import { registerMarketPoll, registerMarketPollScheduler } from "./marketpoll.js";
import { registerPokemonScramble, registerPokemonScrambleScheduler } from "./pokemon_scramble.js";
import { registerTrivia, registerTriviaScheduler } from "./trivia.js";
import { registerLoot, registerLootScheduler } from "./loot.js";
import { registerShuffle } from "./shuffle.js";
import { registerShop } from "./shop.js";
import { registerPoints } from "./points.js";
import { registerWalletLeaderboard } from "./points_leaderboard.js";
import { registerRichardRole } from "./richard_role.js";
import { registerRichardRoleScheduler } from "./richard_role_worker.js";
import { registerVote } from "./vote.js";
import { logRegisterFailure } from "../shared/logging_helpers.js";
import { registerScheduler } from "../shared/scheduler_registry.js";
import { scheduleMetricsCleanup } from "../shared/metrics.js";

const TOOL_MODULES = [
  { id: "shuffle", register: registerShuffle },
  { id: "shop", register: registerShop },
  { id: "points", register: registerPoints },
  { id: "points_leaderboard", register: registerWalletLeaderboard },
  { id: "richardrole", register: registerRichardRole, registerScheduler: registerRichardRoleScheduler },
  { id: "vote", register: registerVote },
  { id: "links", register: registerLinks },
  { id: "promo", register: registerPromo, registerScheduler: registerPromoScheduler },
  { id: "calculator", register: registerCalculator },
  { id: "rarity", register: registerRarity, registerScheduler: registerRarityScheduler },
  { id: "reminders", register: registerReminders },
  { id: "message_counts", register: registerMessageCounts },
  { id: "metrics_export", register: registerMetricsExport, registerScheduler: registerMetricsExportScheduler },
  { id: "sortbox", register: registerSortbox },
  { id: "thread_watch", register: registerThreadWatch, registerScheduler: registerThreadWatchScheduler },
  { id: "marketpoll", register: registerMarketPoll, registerScheduler: registerMarketPollScheduler },
  { id: "pokemon_scramble", register: registerPokemonScramble, registerScheduler: registerPokemonScrambleScheduler },
  { id: "trivia", register: registerTrivia, registerScheduler: registerTriviaScheduler },
  { id: "loot", register: registerLoot, registerScheduler: registerLootScheduler },
];

export function registerTools(register) {
  for (const t of TOOL_MODULES) {
    try {
      t.register(register);
    } catch (e) {
      logRegisterFailure("tools", t.id, e);
    }
  }

  registerLevel4Rarity(register, "Tools");
}

export function registerToolSchedulers(context = {}) {
  try {
    registerScheduler("metrics_cleanup", () => scheduleMetricsCleanup());
  } catch (e) {
    logRegisterFailure("tools.schedulers", "metrics_cleanup", e);
  }

  for (const t of TOOL_MODULES) {
    if (typeof t.registerScheduler !== "function") continue;
    try {
      t.registerScheduler(context);
    } catch (e) {
      logRegisterFailure("tools.schedulers", t.id, e);
    }
  }
}

export function listTools() {
  return TOOL_MODULES.map((t) => t.id);
}
