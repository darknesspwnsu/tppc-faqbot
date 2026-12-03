import { describe, expect, it } from "vitest";
import { ComponentType, MessageFlags } from "discord.js";
import { __testables as loot } from "../../tools/loot.js";
import { __testables as trivia } from "../../tools/trivia.js";
import { __testables as scramble } from "../../tools/pokemon_scramble.js";
import { buttonsOf, textOf } from "../helpers/discord_components.js";

function expectPlatformLimits(payload) {
  const json = JSON.parse(JSON.stringify(payload));
  let count = 0;
  function visit(component) {
    count += 1;
    for (const child of component.components || []) visit(child);
    if (component.accessory) visit(component.accessory);
  }
  json.components.forEach(visit);
  expect(json.flags).toBe(MessageFlags.IsComponentsV2);
  expect(json).not.toHaveProperty("content");
  expect(json).not.toHaveProperty("embeds");
  expect(json.components[0].type).toBe(ComponentType.Container);
  expect(count).toBeLessThanOrEqual(40);
  expect(textOf(json).length).toBeLessThanOrEqual(4000);
}

const winners = Array.from({ length: 1000 }, (_, index) => ({
  userId: String(100000000000000000n + BigInt(index)), displayName: `Winner ${index}`,
}));

describe("reward cards respect Discord's message limits", () => {
  it("fits every trivia question, answer and source credit even with a large group of winners", () => {
    for (const question of trivia.loadCuratedQuestions()) {
      const active = trivia.renderQuestion(question, 30_000, { token: "test" });
      expectPlatformLimits(active);
      expect(buttonsOf(active)).toHaveLength(4);
      for (const awardFailed of [false, true]) {
        const result = trivia.renderResult({ question, winners, responseCount: winners.length, awardFailed, token: "test" });
        expectPlatformLimits(result);
        expect(buttonsOf(result)).toHaveLength(4);
        expect(buttonsOf(result).every(button => button.disabled)).toBe(true);
      }
    }
  });

  it("fits all loot modes and bounded large-winner recaps", () => {
    for (const mode of ["first", "random", "all"]) {
      expectPlatformLimits(loot.renderDrop({ mode, endsAtMs: 30_000, token: "test" }));
      for (const recipients of [[], winners]) {
        for (const awardFailed of [false, true]) {
          const result = loot.renderResult({ mode, winners: recipients, claimCount: winners.length, awardFailed, token: "test" });
          expectPlatformLimits(result);
          expect(buttonsOf(result)[0].disabled).toBe(true);
        }
      }
    }
  });

  it("fits the scramble's active, solved, timed-out and award-error states", () => {
    const payloads = [
      scramble.renderChallenge({ scramble: "kipachu", durationSeconds: 30, endsAtMs: 30_000 }),
      scramble.renderSuccess({ word: "pikachu", userId: "123" }),
      scramble.renderSuccess({ word: "pikachu", userId: "123", awardFailed: true }),
      scramble.renderFailure({ word: "pikachu" }),
    ];
    for (const payload of payloads) {
      expectPlatformLimits(payload);
      expect(buttonsOf(payload)).toEqual([]);
    }
  });
});
