import { Events, Routes } from "discord.js";
import { logger } from "../shared/logger.js";
import { registerScheduler } from "../shared/scheduler_registry.js";
import { clearTimer, startInterval } from "../shared/timer_utils.js";
import * as store from "./richard_role_store.js";
import { validateRichardRole } from "./richard_role_validation.js";

const POLL_MS = 5_000;
const AUDIT_MS = 15 * 60_000;
const watched = new WeakMap();
const reason = "Spectreon points leader";

async function fetchMember(guild, id) {
  try {
    return await guild.client.rest.get(Routes.guildMember(guild.id, id));
  } catch (err) {
    if (err.code === 10007) return null; // Unknown Member, e.g. a wallet whose owner left.
    throw err;
  }
}

async function winningMember(guild, db) {
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const candidates = await store.listRichardCandidates(guild.id, offset, limit, db);
    for (const { userId } of candidates) {
      const member = await fetchMember(guild, userId);
      if (member && !member.user.bot) return member;
    }
    if (candidates.length < limit) return null;
  }
}

async function countHolders(guild, roleId) {
  const counts = await guild.client.rest.get(Routes.guildRoleMemberCounts(guild.id));
  return counts[roleId] ?? 0;
}

async function removeRole(guild, memberId, roleId) {
  try {
    await guild.client.rest.delete(Routes.guildMemberRole(guild.id, memberId, roleId), { reason });
  } catch (err) {
    if (err.code !== 10007) throw err;
  }
}

// Only page through membership if Discord reports holders we cannot already identify.
// Raw pages keep a large guild's membership out of the process's object caches.
async function removeUnexpectedHolders(guild, roleId, winnerId) {
  let after = "0";
  for (;;) {
    const query = new URLSearchParams({ limit: "1000", after });
    const page = await guild.client.rest.get(Routes.guildMembers(guild.id), { query });
    for (const member of page) {
      if (member.user.id !== winnerId && member.roles.includes(roleId)) {
        await removeRole(guild, member.user.id, roleId);
      }
    }
    if (page.length < 1000) return;
    after = page.at(-1).user.id;
  }
}

async function reconcileHolders(guild, roleId, winner, previousHolderId) {
  const winnerId = winner?.user.id;
  const retained = winner?.roles.includes(roleId) ? 1 : 0;
  const count = await countHolders(guild, roleId);
  if (count > retained) {
    const previous = count === retained + 1 && previousHolderId && previousHolderId !== winnerId
      ? await fetchMember(guild, previousHolderId) : null;
    if (previous?.roles.includes(roleId)) await removeRole(guild, previous.user.id, roleId);
    else await removeUnexpectedHolders(guild, roleId, winnerId);
  }
  // A successful DELETE, or the absence of a cached member, cannot by itself
  // establish that nobody else has the title. Verify before issuing a grant.
  if ((count > retained ? await countHolders(guild, roleId) : count) !== retained) {
    throw new Error("Discord role membership changed during the handoff. Retrying.");
  }
  if (winnerId && !retained) {
    await guild.client.rest.put(Routes.guildMemberRole(guild.id, winnerId, roleId), { reason });
    if (await countHolders(guild, roleId) !== 1) {
      throw new Error("Discord has not confirmed a single role holder. Retrying.");
    }
  }
}

function remember(guild, settings) {
  if (settings && (settings.enabled || settings.pending)) watched.set(guild, settings);
  else watched.delete(guild);
  return settings;
}

export function syncRichardRole(guild) {
  return store.withRichardGuildLock(guild.id, async db => {
    const settings = remember(guild, await store.getRichardSettings(guild.id, db));
    if (!settings || (!settings.enabled && !settings.pending)) return settings;
    const result = { revision: settings.revision, holderId: settings.holderId, cleanupComplete: false };
    try {
      if (!guild.available) throw new Error("This server is temporarily unavailable.");
      if (settings.cleanupRoleId) {
        const previousRole = await guild.roles.fetch(settings.cleanupRoleId, { force: true });
        if (previousRole) await reconcileHolders(guild, previousRole.id, null, settings.holderId);
        result.cleanupComplete = true;
        result.holderId = null;
      }
      if (settings.roleId) {
        const role = await guild.roles.fetch(settings.roleId, { force: true });
        if (!role) {
          // The role no longer exists. Preserve a cleanup result before clearing the binding.
          if (result.cleanupComplete) await store.setRichardResult(guild.id, result, db);
          await store.disableMissingRichardRole(guild.id, settings.roleId, db);
          return remember(guild, await store.getRichardSettings(guild.id, db));
        }
        const winner = settings.enabled ? await winningMember(guild, db) : null;
        if (winner) {
          // A selected role can acquire new permissions after staff initially configured it.
          // Refresh permission inputs before handing the role to another member.
          if (!winner.roles.includes(role.id)) await Promise.all([guild.members.fetchMe({ force: true }), guild.channels.fetch()]);
          validateRichardRole(guild, role);
        }
        const latest = await store.getRichardSettings(guild.id, db);
        if (latest?.revision !== result.revision) return remember(guild, latest);
        await reconcileHolders(guild, role.id, winner, result.holderId);
        result.holderId = winner?.user.id ?? null;
      }
    } catch (err) {
      logger.warn("richardrole.sync_failed", { guildId: guild.id, error: logger.serializeError(err) });
      result.lastError = String(err.message || "Discord could not confirm the role update.").slice(0, 300);
    }
    await store.setRichardResult(guild.id, result, db);
    return remember(guild, await store.getRichardSettings(guild.id, db));
  });
}

export function startRichardRoleWorker(client) {
  const requested = new Set();
  const retryAfter = new Map();
  let nextAudit = 0;
  let running = false;
  let stopped = false;

  async function tick() {
    if (running || stopped) return;
    running = true;
    try {
      const audit = Date.now() >= nextAudit;
      const ids = new Set(await store.listRichardGuilds({ pendingOnly: !audit }));
      if (audit) nextAudit = Date.now() + AUDIT_MS;
      for (const id of requested) ids.add(id);
      for (const id of ids) {
        if (stopped) break;
        const guild = client.guilds.cache.get(id);
        if (!guild?.available) { requested.delete(id); retryAfter.delete(id); continue; }
        if ((retryAfter.get(id) || 0) > Date.now()) continue;
        requested.delete(id);
        try {
          const state = await syncRichardRole(guild);
          if (state?.pending && state.lastError) retryAfter.set(id, Date.now() + 60_000);
          else retryAfter.delete(id);
        } catch (err) {
          logger.warn("richardrole.guild_retry", { guildId: id, error: logger.serializeError(err) });
          requested.add(id);
          retryAfter.set(id, Date.now() + 60_000);
        }
      }
    } catch (err) {
      logger.warn("richardrole.poll_failed", { error: logger.serializeError(err) });
    } finally {
      running = false;
    }
  }

  // Raw member events include uncached members. discord.js can omit a high-level
  // leave or emit 'available' instead of an update when a member isn't cached.
  function onPacket({ t, d }) {
    if (!d?.guild_id) return;
    const guild = client.guilds.cache.get(d.guild_id);
    const state = guild && watched.get(guild);
    if (!state) return;
    const roleId = state.roleId;
    const isHolder = d.user?.id === state.holderId;
    switch (t) {
      case "GUILD_MEMBER_ADD":
        if (d.user?.bot) return;
        break;
      case "GUILD_MEMBER_REMOVE":
        if (!isHolder) return;
        break;
      case "GUILD_MEMBER_UPDATE":
        if (!d.roles || (d.roles.includes(roleId) === isHolder && !d.roles.includes(state.cleanupRoleId))) return;
        break;
      case "GUILD_ROLE_DELETE":
      case "GUILD_ROLE_UPDATE": {
        const changed = d.role_id ?? d.role?.id;
        if (changed !== roleId && changed !== state.cleanupRoleId) return;
        break;
      }
      default: return;
    }
    requested.add(guild.id);
  }
  function onAvailable(guild) { requested.add(guild.id); }
  function onDelete(guild) { requested.delete(guild.id); retryAfter.delete(guild.id); watched.delete(guild); }
  client.on(Events.Raw, onPacket);
  client.on(Events.GuildAvailable, onAvailable);
  client.on(Events.GuildCreate, onAvailable);
  client.on(Events.GuildDelete, onDelete);
  const timer = startInterval({ label: "richardrole:scheduler", ms: POLL_MS, fn: tick });
  timer.unref?.();
  void tick();
  return () => {
    stopped = true;
    clearTimer(timer, "richardrole:scheduler");
    client.off(Events.Raw, onPacket);
    client.off(Events.GuildAvailable, onAvailable);
    client.off(Events.GuildCreate, onAvailable);
    client.off(Events.GuildDelete, onDelete);
    requested.clear();
    retryAfter.clear();
  };
}

export function registerRichardRoleScheduler() {
  let stop;
  registerScheduler("richardrole", ({ client }) => { stop = startRichardRoleWorker(client); }, () => stop?.());
}
