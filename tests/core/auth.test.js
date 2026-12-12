import { describe, it, expect, vi, afterEach } from "vitest";
import { PermissionsBitField } from "discord.js";

const originalEnv = { ...process.env };

async function loadAuthModule({ config = {}, throws = false } = {}) {
  vi.resetModules();

  const tsImport = vi.fn(async () => {
    if (throws) throw new Error("no file");
    return { default: config };
  });

  vi.doMock("tsx/esm/api", () => ({ tsImport }));

  const mod = await import("../../auth.js");
  return { ...mod, tsImport };
}

function makeMessage({
  guildId = "g1",
  authorId = "u1",
  admin = false,
  manageGuild = false,
  roleIds = [],
} = {}) {
  return {
    guildId,
    author: { id: authorId },
    member: {
      roles: { cache: new Set(roleIds) },
      permissions: {
        has: (flag) => {
          if (admin && flag === PermissionsBitField.Flags.Administrator) return true;
          if (manageGuild && flag === PermissionsBitField.Flags.ManageGuild) return true;
          return false;
        },
      },
    },
  };
}

function makeInteraction({
  guildId = "g1",
  userId = "u1",
  admin = false,
  manageGuild = false,
  roleIds = [],
} = {}) {
  return {
    guildId,
    user: { id: userId },
    member: {
      user: { id: userId },
      roles: { cache: new Set(roleIds) },
      permissions: {
        has: (flag) => {
          if (admin && flag === PermissionsBitField.Flags.Administrator) return true;
          if (manageGuild && flag === PermissionsBitField.Flags.ManageGuild) return true;
          return false;
        },
      },
    },
  };
}

afterEach(() => {
  process.env = { ...originalEnv };
  vi.clearAllMocks();
});

describe("auth.js", () => {
  it("treats admin or manage guild as adminish", async () => {
    const { isAdminOrPrivileged } = await loadAuthModule({
      config: { g1: { users: [], roles: [] } },
    });

    const adminMsg = makeMessage({ admin: true });
    expect(isAdminOrPrivileged(adminMsg)).toBe(true);

    const manageMsg = makeMessage({ manageGuild: true });
    expect(isAdminOrPrivileged(manageMsg)).toBe(true);
  });

  it("grants privileged users per guild list", async () => {
    const { isAdminOrPrivileged } = await loadAuthModule({
      config: {
        g1: { users: ["u1"], roles: [] },
        g2: { users: ["u2"], roles: [] },
      },
    });

    const msg = makeMessage({ guildId: "g1", authorId: "u1" });
    expect(isAdminOrPrivileged(msg)).toBe(true);

    const other = makeMessage({ guildId: "g1", authorId: "u3" });
    expect(isAdminOrPrivileged(other)).toBe(false);

    const interaction = makeInteraction({ guildId: "g1", userId: "u1" });
    expect(isAdminOrPrivileged(interaction)).toBe(true);

    const otherInteraction = makeInteraction({ guildId: "g1", userId: "u3" });
    expect(isAdminOrPrivileged(otherInteraction)).toBe(false);

    expect(isAdminOrPrivileged({ guildId: "g1", author: { id: "u1" } })).toBe(true);
    expect(isAdminOrPrivileged({ guild: { id: "g1" }, member: { user: { id: "u1" } } })).toBe(true);
    expect(isAdminOrPrivileged(makeMessage({ guildId: "g2", authorId: "u1" }))).toBe(false);
  });

  it("can require Administrator or explicit server privilege for a command", async () => {
    const { isAdminOrPrivileged } = await loadAuthModule({ config: { g1: { users: ["staff"], roles: ["staff-role"] } } });
    const access = { allowManageGuild: false };
    expect(isAdminOrPrivileged(makeInteraction({ manageGuild: true }), access)).toBe(false);
    expect(isAdminOrPrivileged(makeInteraction({ admin: true }), access)).toBe(true);
    expect(isAdminOrPrivileged(makeInteraction({ userId: "staff" }), access)).toBe(true);
    expect(isAdminOrPrivileged(makeInteraction({ roleIds: ["staff-role"] }), access)).toBe(true);
  });

  it("grants configured roles for messages and cached interactions even with no listed users", async () => {
    const { isAdminOrPrivileged } = await loadAuthModule({
      config: { g1: { users: [], roles: ["r1", "r2"] } },
    });
    const msg = makeMessage({ roleIds: ["unlisted", "r2"] });
    const interaction = makeInteraction({ roleIds: ["r1"] });
    expect(isAdminOrPrivileged(msg)).toBe(true);
    expect(isAdminOrPrivileged(interaction)).toBe(true);
    expect(isAdminOrPrivileged(makeMessage({ roleIds: ["unlisted"] }))).toBe(false);
    expect(isAdminOrPrivileged(makeMessage({ guildId: "g2", roleIds: ["r2"] }))).toBe(false);

    msg.member.roles.cache.delete("r2");
    expect(isAdminOrPrivileged(msg)).toBe(false);
  });

  it("supports raw interaction role arrays and malformed permission values without throwing", async () => {
    const { isAdminOrPrivileged } = await loadAuthModule({
      config: { g1: { users: [], roles: ["r1"] } },
    });
    const interaction = makeInteraction();
    interaction.member.roles = ["r1"];
    interaction.member.permissions = "0";
    expect(isAdminOrPrivileged(interaction)).toBe(true);
    interaction.member.permissions = "invalid";
    expect(isAdminOrPrivileged(interaction)).toBe(true);
    interaction.member.roles = ["unlisted"];
    expect(isAdminOrPrivileged(interaction)).toBe(false);
  });

  it("identifies privileged role IDs independently of member permissions", async () => {
    const { isPrivilegedRole } = await loadAuthModule({
      config: { g1: { users: ["u1"], roles: ["r1"] } },
    });
    expect(isPrivilegedRole("g1", "r1")).toBe(true);
    expect(isPrivilegedRole("g1", "u1")).toBe(false);
    expect(isPrivilegedRole("g1", "other")).toBe(false);
    expect(isPrivilegedRole("g2", "r1")).toBe(false);
  });

  it.each([
    ["8", true],
    ["32", true],
    ["0", false],
    ["1024", false],
    ["invalid", false],
  ])("handles raw permission bitfield %s", async (permissions, expected) => {
    const { isAdminOrPrivileged } = await loadAuthModule();
    const interaction = makeInteraction();
    interaction.member.permissions = permissions;
    expect(isAdminOrPrivileged(interaction)).toBe(expected);
  });

  it("uses the interaction's resolved member permissions", async () => {
    const { isAdminOrPrivileged } = await loadAuthModule();
    const interaction = makeInteraction();
    interaction.memberPermissions = new PermissionsBitField(PermissionsBitField.Flags.ManageGuild);
    expect(isAdminOrPrivileged(interaction)).toBe(true);
  });

  it.each([undefined, null, "r1", { cache: {} }, { cache: { has: "invalid" } }])(
    "denies unusable member roles %j",
    async (roles) => {
      const { isAdminOrPrivileged } = await loadAuthModule({
        config: { g1: { users: [], roles: ["r1"] } },
      });
      const msg = makeMessage();
      msg.member.roles = roles;
      expect(isAdminOrPrivileged(msg)).toBe(false);
      delete msg.member;
      expect(isAdminOrPrivileged(msg)).toBe(false);
    }
  );

  it("denies configured access without both server and user identity", async () => {
    const { isAdminOrPrivileged } = await loadAuthModule({
      config: { g1: { users: ["u1"], roles: ["r1"] } },
    });
    expect(isAdminOrPrivileged({ author: { id: "u1" } })).toBe(false);
    expect(isAdminOrPrivileged({ guildId: "g1", member: { roles: ["r1"] } })).toBe(false);
  });

  it("handles a missing TypeScript config without disabling native administrators", async () => {
    const { isAdminOrPrivileged } = await loadAuthModule({ throws: true });

    const msg = makeMessage({ guildId: "g1", authorId: "u1" });
    expect(isAdminOrPrivileged(msg)).toBe(false);
    expect(isAdminOrPrivileged(makeMessage({ roleIds: ["r1"] }))).toBe(false);
    expect(isAdminOrPrivileged(makeMessage({ admin: true }))).toBe(true);
  });

  it.each([
    null,
    [],
    { g1: ["u1"] },
    { g1: { users: ["u1"], roles: null } },
    { g1: { users: [1], roles: [] } },
    { g1: { users: ["u1"], roles: [1] } },
  ].map((config) => [config]))("fails closed for malformed config %j", async (config) => {
    const { isAdminOrPrivileged } = await loadAuthModule({ config });
    expect(isAdminOrPrivileged(makeMessage({ roleIds: ["r1"] }))).toBe(false);
    expect(isAdminOrPrivileged(makeInteraction({ roleIds: ["r1"] }))).toBe(false);
    expect(isAdminOrPrivileged(makeMessage({ manageGuild: true }))).toBe(true);
  });
});
