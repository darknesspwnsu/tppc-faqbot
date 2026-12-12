import { describe, expect, it } from "vitest";
import { EmbedBuilder } from "discord.js";
import { buildInfoReplies, buildInfoReply } from "../../shared/info_embed.js";

function expectValid(replies) {
  for (const { embeds: [embed], allowedMentions } of replies) {
    expect(() => new EmbedBuilder(embed).toJSON()).not.toThrow();
    expect(embed.description?.length || 0).toBeLessThanOrEqual(4096);
    expect(embed.fields?.length || 0).toBeLessThanOrEqual(25);
    const textSize = embed.title.length + (embed.description?.length || 0)
      + (embed.footer?.text.length || 0)
      + (embed.fields || []).reduce((sum, field) => sum + field.name.length + field.value.length, 0);
    expect(textSize).toBeLessThanOrEqual(6000);
    expect(JSON.stringify(embed)).not.toMatch(/\\u(?:d[89ab][0-9a-f]{2}|d[cdef][0-9a-f]{2})/i);
    expect(allowedMentions).toEqual({ parse: [], repliedUser: false });
  }
}

describe("information embeds", () => {
  it("paginates complete entry blocks without dropping entries", () => {
    const entries = Array.from({ length: 45 }, (_, i) => `**#${i + 1}** ${"Scheduled command details ".repeat(12)}`);
    const replies = buildInfoReplies({ title: "📅 Scheduled commands", entries, footer: "This server" });
    expect(replies.length).toBeGreaterThan(1);
    for (const entry of entries) expect(replies.some(({ embeds: [embed] }) => embed.description.includes(entry))).toBe(true);
    for (const [index, { embeds: [embed] }] of replies.entries()) {
      expect(embed.footer.text).toBe(`This server · Page ${index + 1}/${replies.length}`);
    }
    expectValid(replies);
  });

  it("splits oversized descriptions and field values while retaining Unicode and all text", () => {
    const description = "a".repeat(3999) + "😀".repeat(2000);
    const value = "b".repeat(1023) + "😀".repeat(1500);
    const replies = buildInfoReplies({ title: "Information", description, fields: [{ name: "Inputs", value }] });
    expect(replies.map(({ embeds: [embed] }) => embed.description || "").join("")).toBe(description);
    const fieldValues = replies.flatMap(({ embeds: [embed] }) => (embed.fields || []).map((field) => field.value));
    expect(fieldValues.join("")).toBe(value);
    expectValid(replies);
  });

  it("respects both field count and aggregate text budgets", () => {
    for (const value of ["value", "x".repeat(1024)]) {
      const replies = buildInfoReplies({
        title: "T".repeat(256), description: "D".repeat(4000), footer: "F".repeat(1000),
        fields: Array.from({ length: 32 }, (_, i) => ({ name: `Field ${i}`, value, inline: true })),
      });
      expect(replies.flatMap(({ embeds: [embed] }) => embed.fields || [])).toHaveLength(32);
      expectValid(replies);
    }
  });

  it("keeps summary metadata on the first page of a long description", () => {
    const replies = buildInfoReplies({
      title: "Scheduled command", description: "x".repeat(5000),
      fields: [{ name: "Runs at", value: "<t:1767268800:f>" }],
    });
    expect(replies[0].embeds[0].fields).toEqual([{ name: "Runs at", value: "<t:1767268800:f>" }]);
    expectValid(replies);
  });

  it("prefers complete paragraph blocks when splitting long fields", () => {
    const steps = ["Step 1: " + "a".repeat(690), "Step 2: " + "b".repeat(690)];
    const reply = buildInfoReply({ title: "Plan", fields: [{ name: "Steps", value: steps.join("\n\n") }] });
    expect(reply.embeds[0].fields.map((field) => field.value)).toEqual([steps[0] + "\n\n", steps[1]]);
  });

  it("uses a single card for concise and empty states and rejects accidental single-page truncation", () => {
    const reply = buildInfoReply({ title: "Reminders", description: "You have no active reminders." });
    expect(reply.embeds[0].description).toBe("You have no active reminders.");
    expect(reply.embeds[0].color).toBe(0xf0ca67);
    expectValid([reply]);
    expect(() => buildInfoReply({ title: "Long list", entries: ["a".repeat(8000)] })).toThrow(RangeError);
  });
});
