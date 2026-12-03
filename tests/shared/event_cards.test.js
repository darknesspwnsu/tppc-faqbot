import { describe, expect, it } from "vitest";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType, MessageFlags } from "discord.js";
import { EVENT_ACCENTS, eventCard, eventWinners } from "../../shared/event_cards.js";
import { buttonsOf, componentsOf, textOf } from "../helpers/discord_components.js";

describe("scheduled event cards", () => {
  it("serializes a native card with a heading, body, divider and metadata followed by its controls", () => {
    const actions = new ActionRowBuilder().addComponents(new ButtonBuilder()
      .setCustomId("event:test").setLabel("Claim chest").setStyle(ButtonStyle.Primary));
    const payload = eventCard({ title: "Treasure chest", accent: EVENT_ACCENTS.loot,
      body: "Everyone who claims in time wins.", footer: "**Reward:** 1 point\n**Ends:** <t:30:R>", actions: [actions] });
    expect(payload.flags).toBe(MessageFlags.IsComponentsV2);
    expect(payload).not.toHaveProperty("content");
    expect(payload).not.toHaveProperty("embeds");
    expect(payload.allowedMentions).toEqual({ parse: [], repliedUser: false });
    expect(payload.components.map(component => component.type)).toEqual([ComponentType.Container, ComponentType.ActionRow]);
    expect(payload.components[0].accent_color).toBe(EVENT_ACCENTS.loot);
    expect(componentsOf(payload, ComponentType.Separator)).toEqual([expect.objectContaining({ divider: true })]);
    expect(textOf(payload)).toBe("## Treasure chest\nEveryone who claims in time wins.\n**Reward:** 1 point\n**Ends:** <t:30:R>");
    expect(buttonsOf(payload)).toEqual([expect.objectContaining({ custom_id: "event:test", label: "Claim chest" })]);
    expect(buttonsOf(payload)[0].disabled).not.toBe(true);
    expect(() => JSON.stringify(payload)).not.toThrow();
  });

  it("renders a result without controls or an empty footer section", () => {
    const payload = eventCard({ title: "Time’s up", accent: EVENT_ACCENTS.scramble, body: "Nobody solved this one." });
    expect(payload.components).toHaveLength(1);
    expect(buttonsOf(payload)).toEqual([]);
    expect(componentsOf(payload, ComponentType.Separator)).toEqual([]);
  });

  it("bounds large public winner lists without mutating the awarded participants", () => {
    const winners = Array.from({ length: 1000 }, (_, index) => ({ userId: String(100000000000000000n + BigInt(index)) }));
    const before = structuredClone(winners);
    const summary = eventWinners(winners);
    expect(summary.match(/<@/g)).toHaveLength(20);
    expect(summary).toContain("and **980 more**");
    expect(summary.length).toBeLessThan(600);
    expect(winners).toEqual(before);
    expect(eventWinners([])).toBe("");
    expect(eventWinners(winners.slice(0, 2))).toBe(`<@${winners[0].userId}>, <@${winners[1].userId}>`);
  });
});
