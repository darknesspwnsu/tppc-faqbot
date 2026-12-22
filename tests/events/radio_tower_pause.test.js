import { beforeEach, describe, expect, it, vi } from "vitest";

const { execute, detectRadioTower, registerScheduler } = vi.hoisted(() => ({
  execute: vi.fn(),
  detectRadioTower: vi.fn(),
  registerScheduler: vi.fn(),
}));
vi.mock("../../db.js", () => ({ getDb: () => ({ execute }) }));
vi.mock("../../shared/scheduler_registry.js", () => ({ registerScheduler }));
vi.mock("../../shared/metrics.js", () => ({
  metrics: { increment: vi.fn(), incrementSchedulerRun: vi.fn() },
}));
vi.mock("../../rpg/radio_tower.js", () => ({ detectRadioTower, buildRadioTowerMessage: () => "Rocket!" }));
vi.mock("../../tools/promo.js", () => ({ getPromoForGuild: vi.fn(), refreshPromoForGuilds: vi.fn() }));

import { __testables, registerEvents, registerEventSchedulers } from "../../events/events.js";

async function subscriptions(sub, ids = "team_rocket") {
  const register = Object.assign(vi.fn(), { listener: vi.fn(), slash: vi.fn() });
  registerEvents(register);
  const handler = register.slash.mock.calls.find(([def]) => def.name === "subscriptions")[1];
  const reply = vi.fn();
  await handler({
    interaction: {
      user: { id: "u1" },
      options: { getSubcommand: () => sub, getString: () => ids },
      reply,
    },
  });
  return reply.mock.calls[0][0].content;
}

describe("v9 Team Rocket takeover pause", () => {
  beforeEach(() => {
    execute.mockResolvedValue([[]]);
    detectRadioTower.mockResolvedValue(true);
  });

  it("does not schedule or fetch a takeover while other event jobs remain enabled", async () => {
    registerEventSchedulers();
    const jobs = registerScheduler.mock.calls.map(([id]) => id);
    expect(jobs).not.toContain("radio_tower_event");
    expect(jobs).toContain("rpg_events");
    await __testables.checkRadioTowerEvent({}, "startup");
    expect(detectRadioTower).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([false, true])("omits saved and upcoming takeovers with includeAll=%s", async (includeAll) => {
    const { active, upcoming } = await __testables.resolveEventsForList(new Date(), { includeAll });
    expect([...active, ...upcoming].map(event => event.id)).not.toContain("team_rocket");
    expect(execute).not.toHaveBeenCalled();
  });

  it("excludes the pause from new subscriptions, including all", async () => {
    expect(await subscriptions("subscribe")).toContain("paused");
    expect(execute).not.toHaveBeenCalled();
    await subscriptions("subscribe", "all");
    const added = execute.mock.calls.filter(([sql]) => sql.includes("INSERT IGNORE")).map(([, args]) => args[1]);
    expect(added).toContain("weekly_promo");
    expect(added).not.toContain("team_rocket");
  });

  it("keeps saved subscriptions visible as paused and allows opting out", async () => {
    execute.mockResolvedValue([[{ event_id: "team_rocket" }]]);
    expect(await subscriptions("list")).toContain("Team Rocket Takeover (paused)");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await subscriptions("unsubscribe")).toContain("Unsubscribed");
    expect(execute).toHaveBeenLastCalledWith(expect.stringContaining("DELETE"), ["u1", "team_rocket"]);
  });
});
