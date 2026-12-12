import { ApplicationCommandOptionType, Collection, MessageFlags, PermissionsBitField } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerRichardRole } from "../../tools/richard_role.js";
import { configureRichardRole, getRichardSettings, RichardRoleError, withRichardGuildLock } from "../../tools/richard_role_store.js";
import { syncRichardRole } from "../../tools/richard_role_worker.js";
import { validateRichardRole } from "../../tools/richard_role_validation.js";
import { SLASH_EXPOSURE_BY_GUILD } from "../../configs/command_exposure.js";

vi.mock("tsx/esm/api", () => ({ tsImport: async () => ({ default: { guild: { users: ["staff"], roles: ["moderator"] } } }) }));
vi.mock("../../tools/richard_role_store.js", () => ({
  configureRichardRole: vi.fn(), getRichardSettings: vi.fn(), withRichardGuildLock: vi.fn(),
  RichardRoleError: class RichardRoleError extends Error {},
}));
vi.mock("../../tools/richard_role_worker.js", () => ({ syncRichardRole: vi.fn() }));

const perms = PermissionsBitField.Flags;
const db = {};
const enabledSettings = { roleId: "title", holderId: "richest", enabled: true, pending: false, lastError: null };

function setup(sub, { selected, guildId = "guild", user = "admin", permissions = perms.Administrator, memberRoles = [] } = {}) {
  const slash = vi.fn();
  registerRichardRole({ slash });
  const [definition, handle, meta] = slash.mock.calls[0];
  const role = { id: "title", permissions: new PermissionsBitField(), editable: true };
  const guild = {
    id: guildId, fetch: vi.fn(),
    members: { fetchMe: vi.fn(), me: { permissions: new PermissionsBitField(perms.ManageRoles) } },
    roles: { fetch: vi.fn().mockResolvedValue(role) }, channels: { fetch: vi.fn(), cache: new Collection() },
  };
  const interaction = {
    guildId, guild, channelId: "channel", user: { id: user },
    memberPermissions: new PermissionsBitField(permissions), member: { roles: memberRoles },
    options: { getSubcommand: vi.fn(() => sub), getRole: vi.fn(() => selected ? { id: selected } : null) },
    reply: vi.fn(), editReply: vi.fn(), deferReply: vi.fn(async () => { interaction.deferred = true; }),
  };
  return { definition, meta, guild, interaction, role, run: () => handle({ interaction }) };
}

const edit = interaction => interaction.editReply.mock.calls[0][0];
const card = interaction => edit(interaction).embeds[0].toJSON();

beforeEach(() => {
  vi.stubEnv("ALLOWED_CHANNEL_IDS", "");
  withRichardGuildLock.mockImplementation(async (guildId, callback) => callback(db));
  getRichardSettings.mockResolvedValue(null);
  configureRichardRole.mockResolvedValue({ ...enabledSettings, pending: true });
  syncRichardRole.mockResolvedValue(enabledSettings);
});
afterEach(() => {
  delete SLASH_EXPOSURE_BY_GUILD.guild;
  vi.unstubAllEnvs();
});

describe("/richardrole", () => {
  it("registers three guild-only slash subcommands with an optional Discord role picker", () => {
    const { definition, meta } = setup("status");
    expect(meta.admin).toBe(true);
    expect(definition).toMatchObject({ name: "richardrole", dm_permission: false });
    expect(definition.default_member_permissions).toBeUndefined();
    expect(definition.options.map(o => o.name)).toEqual(["enable", "disable", "status"]);
    expect(definition.options[0].options[0]).toMatchObject({ name: "role", type: ApplicationCommandOptionType.Role, required: false });
  });

  it.each(["enable", "disable", "status"])("rejects a Manage Server member before %s reads data or writes it", async sub => {
    const { interaction, run } = setup(sub, { permissions: perms.ManageGuild });
    await run();
    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral, content: expect.stringMatching(/administrators/) }));
    expect(interaction.options.getSubcommand).not.toHaveBeenCalled();
    expect(getRichardSettings).not.toHaveBeenCalled();
    expect(configureRichardRole).not.toHaveBeenCalled();
  });

  it.each([{ user: "staff" }, { memberRoles: ["moderator"] }])("allows configured privileged accounts and roles to read status", async options => {
    const { interaction, run } = setup("status", { permissions: 0n, ...options });
    getRichardSettings.mockResolvedValue({ ...enabledSettings, lastError: "The role is above Spectreon.", pending: true });
    await run();
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    const fields = card(interaction).fields;
    expect(fields.map(field => field.value)).toEqual(["<@&title>", "<@richest>", "The role is above Spectreon."]);
    expect(edit(interaction).allowedMentions).toEqual({ parse: [], repliedUser: false });
    expect(syncRichardRole).not.toHaveBeenCalled();
  });

  it.each(["dm", "hidden", "channel"])("honors %s restrictions before any staff data access", async kind => {
    const { interaction, run } = setup("status");
    if (kind === "dm") interaction.guildId = null;
    if (kind === "hidden") SLASH_EXPOSURE_BY_GUILD.guild = { richardrole: "off" };
    if (kind === "channel") vi.stubEnv("ALLOWED_CHANNEL_IDS", "another");
    await run();
    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
    expect(interaction.options.getSubcommand).not.toHaveBeenCalled();
    expect(getRichardSettings).not.toHaveBeenCalled();
  });

  it("guides staff through first setup when the role has not been created yet", async () => {
    const status = setup("status");
    await status.run();
    expect(card(status.interaction).description).toContain("Disabled.");
    const enable = setup("enable");
    await enable.run();
    expect(edit(enable.interaction).content).toMatch(/Choose a Discord role/);
    expect(configureRichardRole).not.toHaveBeenCalled();
  });

  it.each([false, true])("enables a selected or previously saved role (resume = %s) and reports the confirmed holder", async resume => {
    const { guild, interaction, run } = setup("enable", { selected: resume ? null : "title" });
    if (resume) getRichardSettings.mockResolvedValue({ ...enabledSettings, enabled: false });
    await run();
    expect(guild.roles.fetch).toHaveBeenCalledWith("title", { force: true });
    expect(configureRichardRole).toHaveBeenCalledWith("guild", { enabled: true, roleId: "title" }, db);
    expect(syncRichardRole).toHaveBeenCalledWith(guild);
    expect(card(interaction).fields[1].value).toBe("<@richest>");
  });

  it("disables without requiring the old role to be manageable and reports pending cleanup", async () => {
    const { guild, run, interaction } = setup("disable");
    getRichardSettings.mockResolvedValue(enabledSettings);
    syncRichardRole.mockResolvedValue({ ...enabledSettings, enabled: false, pending: true });
    await run();
    expect(guild.roles.fetch).not.toHaveBeenCalled();
    expect(configureRichardRole).toHaveBeenCalledWith("guild", { enabled: false, roleId: "title" }, db);
    expect(card(interaction).fields.at(-1).name).toBe("Update pending");
  });

  it.each([null, "title"])("can disable an already-disabled or deleted role again (%s)", async roleId => {
    const { interaction, run } = setup("disable");
    getRichardSettings.mockResolvedValue({ ...enabledSettings, roleId, enabled: false, holderId: null, lastError: roleId ? null : "Role was deleted." });
    await run();
    expect(card(interaction).description).toContain("Disabled.");
    expect(configureRichardRole).not.toHaveBeenCalled();
    expect(syncRichardRole).not.toHaveBeenCalled();
  });

  it("handles a deleted selection and conflicts with purchased roles without syncing", async () => {
    const deleted = setup("enable", { selected: "title" });
    deleted.guild.roles.fetch.mockRejectedValue(Object.assign(new Error(), { code: 10011 }));
    await deleted.run();
    expect(edit(deleted.interaction).content).toMatch(/no longer exists/);
    expect(configureRichardRole).not.toHaveBeenCalled();
    const reserved = setup("enable", { selected: "title" });
    configureRichardRole.mockRejectedValue(new RichardRoleError("A member owns this role from the shop."));
    await reserved.run();
    expect(edit(reserved.interaction).content).toMatch(/from the shop/);
    expect(syncRichardRole).not.toHaveBeenCalled();
  });
});

describe("Richard role eligibility", () => {
  it.each(["everyone", "managed", "booster", "privileged", "guild permission", "channel grant", "missing permission", "hierarchy"])("rejects %s roles", kind => {
    const { guild, role } = setup("enable");
    if (kind === "everyone") role.id = guild.id;
    if (kind === "managed") role.managed = true;
    if (kind === "booster") role.tags = { premiumSubscriberRole: true };
    if (kind === "privileged") role.id = "moderator";
    if (kind === "guild permission") role.permissions.add(perms.ManageGuild);
    if (kind === "channel grant") guild.channels.cache.set("channel", { permissionOverwrites: { cache: new Map([[role.id, { allow: new PermissionsBitField(perms.ViewChannel) }]]) } });
    if (kind === "missing permission") guild.members.me.permissions.remove(perms.ManageRoles);
    if (kind === "hierarchy") role.editable = false;
    expect(() => validateRichardRole(guild, role)).toThrow(RichardRoleError);
  });

  it.each(["331095682335375361", "330152688488546312", "398953158690471948", "1193545283812982856"])("protects the server's reserved verification and contest role %s", id => {
    const { guild, role } = setup("enable", { guildId: "329934860388925442" });
    role.id = id;
    expect(() => validateRichardRole(guild, role)).toThrow(/reserved/);
  });
});
