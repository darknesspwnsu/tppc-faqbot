import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";

import { registerPowerPlant, __testables } from "../../rpg/powerplant.js";

const { fetchPage, getLeaderboard, upsertLeaderboard } = vi.hoisted(() => ({
  fetchPage: vi.fn(), getLeaderboard: vi.fn(), upsertLeaderboard: vi.fn(),
}));
vi.mock("../../rpg/client_factory.js", () => ({ createRpgClientFactory: () => () => ({ fetchPage }) }));
vi.mock("../../rpg/storage.js", () => ({ getLeaderboard, upsertLeaderboard }));
vi.mock("../../shared/logger.js", () => ({ logger: { warn: vi.fn(), serializeError: String } }));

const { parsePowerPlantController, parsePowerPlant } = __testables;
const control = '<p class="event-center">The Power Plant is currently controlled by <strong>Team Aqua</strong>!</p>';
const energy = `<h2 class="event-subhead">Energy Produced This Month</h2>
  <table class="content-table">
    <thead><tr><th>Team TPPC</th><th>Team Rocket</th><th>Team Magma</th><th>Team Aqua</th><th>Team Galactic</th></tr></thead>
    <tbody><tr><td>308</td><td>30</td><td>5</td><td>111</td><td>0</td></tr></tbody>
  </table>`;

describe("rpg power plant parsing", () => {
  it("parses the controlling team", () => {
    const html = `
      <div id="body">
        <div id="inner">
          <p class="center">The Power Plant is currently controlled by <strong>Team Magma</strong>!</p>
        </div>
      </div>
    `;
    expect(parsePowerPlantController(html)).toBe("Team Magma");
  });

  it("returns null when not found", () => {
    expect(parsePowerPlantController("<p>Nope</p>")).toBeNull();
  });

  it("reads the matching energy table in descending order, independent of the controller", () => {
    const previous = energy.replace("This Month", "Last Month").replace("308", "999");
    expect(parsePowerPlant(control + previous + energy)).toEqual({
      controller: "Team Aqua",
      standings: [
        { team: "Team TPPC", energy: 308 }, { team: "Team Aqua", energy: 111 },
        { team: "Team Rocket", energy: 30 }, { team: "Team Magma", energy: 5 },
        { team: "Team Galactic", energy: 0 },
      ],
    });
  });
});

async function runCommand() {
  const register = vi.fn();
  registerPowerPlant(register);
  const [name, handler, , opts] = register.mock.calls[0];
  expect(name).toBe("!powerplant");
  expect(opts.aliases).toContain("!pp");
  const message = { guildId: "g1", reply: vi.fn() };
  await handler({ message });
  expect(message.reply).toHaveBeenCalledTimes(1);
  return message.reply.mock.calls[0][0];
}

describe("v9 Power Plant command", () => {
  beforeEach(() => {
    vi.stubEnv("RPG_USERNAME", "test");
    vi.stubEnv("RPG_PASSWORD", "test");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("upgrades a controller-only cache, includes ties and zero, and reuses the complete result", async () => {
    getLeaderboard.mockResolvedValueOnce({ updatedAt: Date.now(), payload: { controller: "Team Aqua" } });
    fetchPage.mockResolvedValueOnce(control + energy.replace("308", "1,234").replace("111", "1,234"));
    const reply = await runCommand();
    expect(reply.allowedMentions.parse).toEqual([]);
    const embed = reply.embeds[0];
    expect(embed.description).toContain("Currently controlled by Team Aqua");
    expect(embed.description).toContain("🥇 Team TPPC — **1,234 energy**");
    expect(embed.description).toContain("🥇 Team Aqua — **1,234 energy**");
    expect(embed.description).toContain("Team Galactic — **0 energy**");
    expect(embed.footer.text).toContain("!wiki power plant");
    expect(upsertLeaderboard).toHaveBeenCalledExactlyOnceWith({
      challenge: "powerplant", payload: { controller: "Team Aqua", standings: expect.any(Array) },
    });
    getLeaderboard.mockResolvedValueOnce({ ...upsertLeaderboard.mock.calls[0][0], updatedAt: Date.now() });
    expect(await runCommand()).toEqual(reply);
    expect(fetchPage).toHaveBeenCalledExactlyOnceWith("https://www.tppcrpg.net/power_plant.php");
  });

  it.each([
    ["2026-12-03T05:06:00Z", "2026-12-03T05:01:00Z"],
    ["2027-01-01T05:01:00Z", "2027-01-01T04:59:00Z"],
  ])("refreshes at five minutes or a new TPPC month (%s)", async (now, cachedAt) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    getLeaderboard.mockResolvedValueOnce({ payload: parsePowerPlant(control + energy), updatedAt: Date.parse(cachedAt) });
    fetchPage.mockResolvedValueOnce(control.replace("Aqua", "Rocket") + energy);
    expect((await runCommand()).embeds[0].description).toContain("Currently controlled by Team Rocket");
  });

  it("shows standings without assigning control to the leading team", async () => {
    fetchPage.mockResolvedValueOnce(energy);
    const { description } = (await runCommand()).embeds[0];
    expect(description).toContain("Current controller unavailable");
    expect(description).toContain("Team TPPC — **308 energy**");
    expect(upsertLeaderboard).not.toHaveBeenCalled();
  });

  it.each([energy.replace("<td>0</td>", ""), energy.replace("308", "unknown"), ""])(
    "keeps the controller without caching incomplete standings", async html => {
      fetchPage.mockResolvedValueOnce(control + html);
      const { description } = (await runCommand()).embeds[0];
      expect(description).toContain("Currently controlled by Team Aqua");
      expect(description).toContain("standings are unavailable");
      expect(upsertLeaderboard).not.toHaveBeenCalled();
    }
  );

  it("reports missing and failed pages without caching them", async () => {
    fetchPage.mockResolvedValueOnce("<form>Login</form>").mockRejectedValueOnce(new Error("network"));
    expect(await runCommand()).toContain("Unable to load");
    expect(await runCommand()).toContain("Unable to load");
    expect(upsertLeaderboard).not.toHaveBeenCalled();
  });
});
