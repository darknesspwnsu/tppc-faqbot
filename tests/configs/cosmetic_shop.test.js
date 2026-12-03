import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../auth.js", () => ({ isPrivilegedRole: vi.fn(() => false) }));

import { isPrivilegedRole } from "../../auth.js";
import { isProtectedShopRole, SHOP_PROTECTED_ROLES_BY_GUILD } from "../../configs/cosmetic_shop.js";
import { CONTEST_ROLES_BY_GUILD, CONTEST_TOGGLE_ROLE_BY_GUILD } from "../../configs/contest_roles.js";

beforeEach(() => {
  vi.clearAllMocks();
  isPrivilegedRole.mockReturnValue(false);
});

afterEach(() => {
  delete SHOP_PROTECTED_ROLES_BY_GUILD.fixture_guild;
});

describe("protected cosmetic shop roles", () => {
  it("rejects privileged bot roles even without Discord permissions", () => {
    isPrivilegedRole.mockImplementation((guildId, roleId) => guildId === "fixture_guild" && roleId === "staff_role");
    expect(isProtectedShopRole("fixture_guild", "staff_role")).toBe(true);
    expect(isProtectedShopRole("other_guild", "staff_role")).toBe(false);
    expect(isProtectedShopRole("fixture_guild", "cosmetic_role")).toBe(false);
  });

  it("protects configured special role IDs only in their server", () => {
    SHOP_PROTECTED_ROLES_BY_GUILD.fixture_guild = ["custom_booster", "special_award"];
    expect(isProtectedShopRole("fixture_guild", "custom_booster")).toBe(true);
    expect(isProtectedShopRole("fixture_guild", "special_award")).toBe(true);
    expect(isProtectedShopRole("fixture_guild", "cosmetic_role")).toBe(false);
    expect(isProtectedShopRole("other_guild", "custom_booster")).toBe(false);
  });

  it("keeps contest notification and participation roles outside the shop", () => {
    for (const [guildId, roleId] of Object.entries(CONTEST_TOGGLE_ROLE_BY_GUILD)) {
      expect(isProtectedShopRole(guildId, roleId)).toBe(true);
      expect(isProtectedShopRole("unconfigured_guild", roleId)).toBe(false);
    }
    for (const [guildId, channels] of Object.entries(CONTEST_ROLES_BY_GUILD)) {
      for (const { roleId } of Object.values(channels)) {
        expect(isProtectedShopRole(guildId, roleId)).toBe(true);
        expect(isProtectedShopRole("unconfigured_guild", roleId)).toBe(false);
      }
    }
  });

  it("permits unlisted cosmetic role IDs", () => {
    expect(isProtectedShopRole("unconfigured_guild", "cosmetic_role")).toBe(false);
  });
});
