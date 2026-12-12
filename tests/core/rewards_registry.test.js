import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../auth.js", () => ({
  isAdminOrPrivileged: vi.fn(() => false), isPrivilegedRole: vi.fn(() => false),
}));
vi.mock("../../shared/metrics.js", () => ({
  metrics: { increment: vi.fn(), incrementExternalFetch: vi.fn(), incrementSchedulerRun: vi.fn() },
}));
vi.mock("../../configs/command_exposure.js", () => ({
  DEFAULT_EXPOSURE: "bang", DEFAULT_SLASH_EXPOSURE: "on",
  COMMAND_EXPOSURE_BY_GUILD: { guild_q: { "shop.admin": "q" } },
  SLASH_EXPOSURE_BY_GUILD: {
    guild_hidden: { shop: "off", inventory: "off", refund: "off", balance: "off", currency: "off", shopadmin: "off", richardrole: "off" },
  },
  COMMAND_CHANNEL_POLICY_BY_GUILD: {},
}));
vi.mock("../../db.js", () => ({ getDb: vi.fn(() => { throw new Error("Registry tests must not access the database."); }) }));
vi.mock("../../trades/trades.js", () => ({ registerTrades: vi.fn() }));
vi.mock("../../tools/tools.js", () => ({ registerTools: vi.fn() }));
vi.mock("../../info/info.js", () => ({ registerInfo: vi.fn() }));
vi.mock("../../verification/verification.js", () => ({ registerVerification: vi.fn() }));
vi.mock("../../contests/contests.js", () => ({ registerContests: vi.fn() }));
vi.mock("../../games/games.js", () => ({ registerGames: vi.fn() }));
vi.mock("../../rpg/rpg.js", () => ({ registerRpg: vi.fn() }));
vi.mock("../../toybox.js", () => ({ registerToybox: vi.fn() }));
vi.mock("../../tools/rarity.js", () => ({ handleRarityInteraction: vi.fn() }));
vi.mock("../../rpg/leaderboard.js", () => ({ handleLeaderboardInteraction: vi.fn() }));
vi.mock("../../rpg/pokedex.js", () => ({ handlePokedexInteraction: vi.fn() }));
vi.mock("../../rpg/rpginfo.js", () => ({ handleRpgInfoInteraction: vi.fn() }));

import { buildCommandRegistry } from "../../commands.js";
import { isAdminOrPrivileged } from "../../auth.js";
import { getDb } from "../../db.js";
import { registerTools } from "../../tools/tools.js";
import { registerShop } from "../../tools/shop.js";
import { registerPoints } from "../../tools/points.js";
import { registerRichardRole } from "../../tools/richard_role.js";

const publicSlashCommands = ["balance", "inventory", "refund", "shop"];
const viewer = guildId => ({ guildId, author: { id: "123" }, member: { roles: { cache: new Map() } } });
const allLines = pages => pages.flatMap(page => page.lines);

beforeEach(() => {
  vi.clearAllMocks();
  isAdminOrPrivileged.mockReturnValue(false);
  registerTools.mockImplementation(register => {
    registerShop(register);
    registerPoints(register);
    registerRichardRole(register);
  });
});

describe("reward commands through the real command registry", () => {
  it("registers catalogue administration on both slash and bang alongside the rewards commands", () => {
    const registry = buildCommandRegistry({});
    const names = ["balance", "currency", "inventory", "refund", "richardrole", "shop", "shopadmin"];
    expect(registry.slashDefs().map(def => def.name)).toEqual(names);
    expect(registry.listSlash()).toEqual(names);
    expect(registry.listBang()).toContain("!shopadmin");
    for (const name of ["!shop", "?shop", "!points", "?points", "!pointsadmin", "?pointsadmin", "!inventory", "!refund", "!balance", "!currency"]) {
      expect(registry.listBang()).not.toContain(name);
    }
    expect(getDb).not.toHaveBeenCalled();
  });

  it("shows member slash commands and hides staff controls from an ordinary member's help", () => {
    const registry = buildCommandRegistry({});
    const pages = registry.helpModel("guild_visible", viewer("guild_visible"));
    const tools = pages.find(page => page.category === "Tools");
    for (const name of publicSlashCommands) {
      expect(tools.lines.some(line => line.startsWith(`/${name} — `))).toBe(true);
    }
    const lines = allLines(pages);
    expect(lines.some(line => line.startsWith("/currency — "))).toBe(false);
    expect(lines.some(line => line.startsWith("/shopadmin — "))).toBe(false);
    expect(lines.some(line => line.startsWith("/richardrole — "))).toBe(false);
    expect(lines.some(line => line.startsWith("!shopadmin — "))).toBe(false);
    expect(pages.some(page => page.category === "Admin")).toBe(false);
    expect(getDb).not.toHaveBeenCalled();
  });

  it("shows currency and catalogue setup in staff help while preserving the member commands", () => {
    const registry = buildCommandRegistry({});
    isAdminOrPrivileged.mockReturnValue(true);
    const pages = registry.helpModel("guild_visible", viewer("guild_visible"));
    const admin = pages.find(page => page.category === "Admin");
    expect(admin.lines.some(line => line.startsWith("/currency — "))).toBe(true);
    expect(admin.lines.some(line => line.startsWith("/shopadmin — "))).toBe(true);
    expect(admin.lines.some(line => line.startsWith("/richardrole — "))).toBe(true);
    expect(admin.lines.some(line => line.startsWith("!shopadmin — "))).toBe(true);
    for (const name of publicSlashCommands) {
      expect(allLines(pages).some(line => line.startsWith(`/${name} — `))).toBe(true);
    }
    expect(getDb).not.toHaveBeenCalled();
  });

  it("uses the target guild's slash exposure and catalogue administration prefix in help", () => {
    const registry = buildCommandRegistry({});
    const hiddenLines = allLines(registry.helpModel("guild_hidden", viewer("guild_hidden")));
    for (const name of [...publicSlashCommands, "currency"]) {
      expect(hiddenLines.some(line => line.startsWith(`/${name} — `))).toBe(false);
    }
    isAdminOrPrivileged.mockReturnValue(true);
    const hiddenStaff = allLines(registry.helpModel("guild_hidden", viewer("guild_hidden")));
    expect(hiddenStaff.some(line => line.startsWith("/shopadmin — "))).toBe(false);
    expect(hiddenStaff.some(line => line.startsWith("/richardrole — "))).toBe(false);
    expect(hiddenStaff.some(line => line.startsWith("!shopadmin — "))).toBe(true);
    const qLines = allLines(registry.helpModel("guild_q", viewer("guild_q")));
    expect(qLines.some(line => line.startsWith("?shopadmin — "))).toBe(true);
    expect(qLines.some(line => line.startsWith("!shopadmin — "))).toBe(false);
    expect(qLines.some(line => line.startsWith("/shop — "))).toBe(true);
    expect(getDb).not.toHaveBeenCalled();
  });
});
