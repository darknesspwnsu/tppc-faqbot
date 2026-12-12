import { EventEmitter } from "node:events";
import { Events, Routes } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../tools/richard_role_store.js", () => ({
  withRichardGuildLock: vi.fn(), getRichardSettings: vi.fn(), listRichardGuilds: vi.fn(),
  listRichardCandidates: vi.fn(), setRichardResult: vi.fn(), disableMissingRichardRole: vi.fn(),
}));
vi.mock("../../tools/richard_role_validation.js", () => ({ validateRichardRole: vi.fn() }));
import * as store from "../../tools/richard_role_store.js";
import { validateRichardRole } from "../../tools/richard_role_validation.js";
import { startRichardRoleWorker, syncRichardRole } from "../../tools/richard_role_worker.js";

const gid = "777";
const roleId = "999";
const unknownMember = () => Object.assign(new Error("Unknown member"), { code: 10007 });

function fixture({ ranked = [], members = {}, settings = {} } = {}) {
  const state = { roleId, enabled: true, pending: true, holderId: null, revision: "1", ...settings };
  const users = new Map(Object.entries(members).map(([id, roles]) => [id, { user: { id, bot: false }, roles: [...roles] }]));
  const db = {};
  store.getRichardSettings.mockImplementation(async () => ({ ...state }));
  store.withRichardGuildLock.mockImplementation(async (_id, action) => action(db));
  store.listRichardCandidates.mockImplementation(async (_id, offset, limit) => ranked.slice(offset, offset + limit).map(userId => ({ userId })));
  store.listRichardGuilds.mockImplementation(async ({ pendingOnly }) => !pendingOnly || state.pending ? [gid] : []);
  store.setRichardResult.mockImplementation(async (_id, result) => {
    if (state.revision !== result.revision) return false;
    state.holderId = result.holderId;
    state.lastError = result.lastError || null;
    state.pending = Boolean(result.lastError);
    if (result.cleanupComplete) state.cleanupRoleId = null;
    return true;
  });
  store.disableMissingRichardRole.mockImplementation(async () => Object.assign(state, { roleId: null, enabled: false, pending: false, holderId: null }));
  const actions = [];
  const rest = {
    get: vi.fn(async (path, options) => {
      if (path === Routes.guildRoleMemberCounts(gid)) {
        const counts = {};
        for (const member of users.values()) for (const role of member.roles) counts[role] = (counts[role] || 0) + 1;
        return counts;
      }
      if (path === Routes.guildMembers(gid)) {
        return structuredClone([...users.values()].filter(m => BigInt(m.user.id) > BigInt(options.query.get('after'))).slice(0, 1000));
      }
      const member = users.get(path.split('/').at(-1));
      if (!member) throw unknownMember();
      return structuredClone(member);
    }),
    delete: vi.fn(async path => {
      const [, , , , id, , role] = path.split('/');
      const member = users.get(id);
      if (!member) throw unknownMember();
      member.roles = member.roles.filter(existing => existing !== role);
      actions.push(`remove ${id} ${role}`);
    }),
    put: vi.fn(async path => {
      const [, , , , id, , role] = path.split('/');
      users.get(id).roles.push(role);
      actions.push(`add ${id} ${role}`);
    }),
  };
  const client = Object.assign(new EventEmitter(), { guilds: { cache: new Map() }, rest });
  const guild = { id: gid, available: true, client, roles: { fetch: vi.fn(async id => ({ id })) },
    members: { fetchMe: vi.fn() }, channels: { fetch: vi.fn() } };
  client.guilds.cache.set(gid, guild);
  return { client, guild, rest, users, state, actions, ranked };
}

beforeEach(() => vi.resetAllMocks());
afterEach(() => vi.useRealTimers());

describe("Richard role reconciliation", () => {
  it("takes the store's first-to-reach winner, removes the incumbent before granting and preserves other roles", async () => {
    const { guild, rest, users, actions, state } = fixture({ ranked: ["12", "10"],
      members: { 10: [roleId, "custom"], 12: ["other"] }, settings: { holderId: "10" } });
    await syncRichardRole(guild);
    expect(actions).toEqual(["remove 10 999", "add 12 999"]);
    expect(state).toMatchObject({ holderId: "12", pending: false });
    expect(users.get("10").roles).toEqual(["custom"]);
    expect(users.get("12").roles).toEqual(["other", roleId]);
    expect(rest.get.mock.calls.some(([path]) => path === Routes.guildMembers(gid))).toBe(false);
    expect(store.withRichardGuildLock).toHaveBeenCalledWith(gid, expect.any(Function));
    await syncRichardRole(guild);
    expect(actions).toHaveLength(2);
  });

  it("finds uncached manual duplicates past the first 1,000 member page on startup", async () => {
    const members = Object.fromEntries(Array.from({ length: 1003 }, (_, i) => [String(i + 1), i >= 1000 ? [roleId] : []]));
    const { guild, actions, rest, state } = fixture({ ranked: ["1"], members });
    await syncRichardRole(guild);
    expect(actions).toEqual(["remove 1001 999", "remove 1002 999", "remove 1003 999", "add 1 999"]);
    expect(rest.get.mock.calls.filter(([path]) => path === Routes.guildMembers(gid))).toHaveLength(2);
    expect(state.holderId).toBe("1");
  });

  it("stops on a removal failure and retries cleanly without creating a second holder", async () => {
    const { guild, rest, state, actions } = fixture({ ranked: ["2"], members: { 1: [roleId], 2: [] }, settings: { holderId: "1" } });
    rest.delete.mockRejectedValueOnce(new Error("Missing permissions"));
    await syncRichardRole(guild);
    expect(rest.put).not.toHaveBeenCalled();
    expect(state).toMatchObject({ pending: true, lastError: "Missing permissions" });
    await syncRichardRole(guild);
    expect(actions).toEqual(["remove 1 999", "add 2 999"]);
    expect(state.pending).toBe(false);
  });

  it("requires confirmed removal if Discord acknowledges the request while the old member still has the role", async () => {
    const { guild, rest, state } = fixture({ ranked: ["2"], members: { 1: [roleId], 2: [] }, settings: { holderId: "1" } });
    rest.delete.mockResolvedValueOnce(undefined);
    await syncRichardRole(guild);
    expect(rest.put).not.toHaveBeenCalled();
    expect(state.pending).toBe(true);
  });

  it("refuses to grant a role that became privileged after configuration", async () => {
    const { guild, rest, state } = fixture({ ranked: ["1"], members: { 1: [] } });
    validateRichardRole.mockImplementationOnce(() => { throw new Error("Cannot assign a privileged role"); });
    await syncRichardRole(guild);
    expect(rest.put).not.toHaveBeenCalled();
    expect(state.pending).toBe(true);
  });

  it("skips members who left and bot accounts, including beyond the first page of wallets", async () => {
    const ranked = [...Array.from({ length: 100 }, (_, i) => String(i + 1)), "101", "102"];
    const { guild, users, state } = fixture({ ranked, members: { 101: [], 102: [] } });
    users.get("101").user.bot = true;
    await syncRichardRole(guild);
    expect(state.holderId).toBe("102");
    expect(store.listRichardCandidates).toHaveBeenCalledTimes(2);
  });

  it("leaves the title vacant when no wallet qualifies and cleans up every holder on disable", async () => {
    const vacant = fixture({ members: { 9: [roleId] }, settings: { holderId: "9" } });
    await syncRichardRole(vacant.guild);
    expect(vacant.actions).toEqual(["remove 9 999"]);
    expect(vacant.state.holderId).toBeNull();
    const disabled = fixture({ ranked: ["10"], members: { 9: [roleId], 10: [roleId] }, settings: { enabled: false, holderId: "9" } });
    await syncRichardRole(disabled.guild);
    expect(disabled.actions).toEqual(["remove 9 999", "remove 10 999"]);
    expect(disabled.state).toMatchObject({ enabled: false, roleId, pending: false });
  });

  it("clears every old role grant before switching to a replacement role", async () => {
    const { guild, state, actions } = fixture({ ranked: ["3"], members: { 1: ["old"], 2: ["old"], 3: [] },
      settings: { cleanupRoleId: "old", holderId: "1" } });
    await syncRichardRole(guild);
    expect(actions).toEqual(["remove 1 old", "remove 2 old", "add 3 999"]);
    expect(state).toMatchObject({ cleanupRoleId: null, holderId: "3" });
  });

  it("parks a deleted role and lets the database remember the missing-role reason", async () => {
    const { guild, actions } = fixture();
    guild.roles.fetch.mockResolvedValueOnce(null);
    await syncRichardRole(guild);
    expect(store.disableMissingRichardRole).toHaveBeenCalledWith(gid, roleId, expect.anything());
    expect(actions).toEqual([]);
  });

  it("leaves a new wallet revision pending when a balance changes during the Discord handoff", async () => {
    const { guild, state } = fixture({ ranked: ["2"], members: { 2: [] } });
    validateRichardRole.mockImplementationOnce(() => { state.revision = "2"; });
    await syncRichardRole(guild);
    expect(state.pending).toBe(true);
    await syncRichardRole(guild);
    expect(state).toMatchObject({ pending: false, holderId: "2" });
  });

  it("checks startup, responds to manual grants, and stops polling on shutdown", async () => {
    vi.useFakeTimers();
    const { client, users, actions, state } = fixture({ ranked: ["1", "2"], members: { 1: [], 2: [] } });
    const stop = startRichardRoleWorker(client);
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(state).toMatchObject({ pending: false, holderId: "1" });
      users.get("2").roles.push(roleId);
      client.emit(Events.Raw, { t: "GUILD_MEMBER_UPDATE", d: { guild_id: gid, user: { id: "2" }, roles: [roleId] } });
      await vi.advanceTimersByTimeAsync(5000);
      expect(actions).toEqual(["add 1 999", "remove 2 999"]);
      users.delete("1");
      client.emit(Events.Raw, { t: "GUILD_MEMBER_REMOVE", d: { guild_id: gid, user: { id: "1" } } });
      await vi.advanceTimersByTimeAsync(5000);
      expect(state.holderId).toBe("2");
    } finally { stop(); }
    const calls = store.listRichardGuilds.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60000);
    expect(store.listRichardGuilds).toHaveBeenCalledTimes(calls);
    expect(client.listenerCount(Events.Raw)).toBe(0);
  });
});
