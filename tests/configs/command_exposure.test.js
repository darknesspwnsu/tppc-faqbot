import { describe, it, expect } from "vitest";

import {
  DEFAULT_EXPOSURE,
  DEFAULT_SLASH_EXPOSURE,
  COMMAND_EXPOSURE_BY_GUILD,
  COMMAND_CHANNEL_POLICY_BY_GUILD,
  SLASH_EXPOSURE_BY_GUILD,
} from "../../configs/command_exposure.js";

const VALID_EXPOSURES = new Set(["bang", "q", "off"]);
const VALID_SLASH_EXPOSURES = new Set(["on", "off"]);

function isStringArray(value) {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

describe("command_exposure config", () => {
  it("limits member shop commands to botspam or the dev channel with staff bypass", () => {
    const official = COMMAND_CHANNEL_POLICY_BY_GUILD["329934860388925442"];
    const dev = COMMAND_CHANNEL_POLICY_BY_GUILD["1332822580708511815"];
    for (const logicalId of ["shop.main", "points.main"]) {
      expect(official[logicalId]).toEqual({ allow: official["toybox.m8ball"].allow, silent: false, allowAdminBypass: true });
      expect(dev[logicalId]).toEqual({ allow: ["1453526991176204428"], silent: false, allowAdminBypass: true });
    }
    expect(official["points.admin"]).toBeUndefined();
    expect(official["shop.admin"]).toBeUndefined();
    expect(official["toybox.m8ball"]).toEqual({ allow: ["331114564966154240"], silent: true, allowAdminBypass: true });
    expect(official["rng.awesome"]).toEqual({ allow: ["331114564966154240", "551243336187510784"], silent: true, allowAdminBypass: true });
  });
  it("uses a valid DEFAULT_EXPOSURE", () => {
    expect(VALID_EXPOSURES.has(DEFAULT_EXPOSURE)).toBe(true);
  });

  it("uses a valid DEFAULT_SLASH_EXPOSURE", () => {
    expect(VALID_SLASH_EXPOSURES.has(DEFAULT_SLASH_EXPOSURE)).toBe(true);
  });

  it("uses only valid exposure values per guild", () => {
    for (const [guildId, mappings] of Object.entries(COMMAND_EXPOSURE_BY_GUILD)) {
      expect(typeof guildId).toBe("string");
      for (const [logicalId, exposure] of Object.entries(mappings || {})) {
        expect(typeof logicalId).toBe("string");
        expect(VALID_EXPOSURES.has(exposure)).toBe(true);
      }
    }
  });

  it("validates channel policy shapes", () => {
    for (const [guildId, policies] of Object.entries(COMMAND_CHANNEL_POLICY_BY_GUILD)) {
      expect(typeof guildId).toBe("string");
      for (const [logicalId, policy] of Object.entries(policies || {})) {
        expect(typeof logicalId).toBe("string");
        expect(typeof policy).toBe("object");

        const keys = Object.keys(policy);
        for (const key of keys) {
          expect(["allow", "deny", "silent", "allowAdminBypass"].includes(key)).toBe(true);
        }

        if ("allow" in policy) expect(isStringArray(policy.allow)).toBe(true);
        if ("deny" in policy) expect(isStringArray(policy.deny)).toBe(true);
        if ("silent" in policy) expect(typeof policy.silent === "boolean").toBe(true);
        if ("allowAdminBypass" in policy) {
          expect(typeof policy.allowAdminBypass === "boolean").toBe(true);
        }
      }
    }
  });

  it("uses only valid slash exposure values per guild", () => {
    for (const [guildId, mappings] of Object.entries(SLASH_EXPOSURE_BY_GUILD)) {
      expect(typeof guildId).toBe("string");
      for (const [commandName, exposure] of Object.entries(mappings || {})) {
        expect(typeof commandName).toBe("string");
        expect(VALID_SLASH_EXPOSURES.has(exposure)).toBe(true);
      }
    }
  });

});
