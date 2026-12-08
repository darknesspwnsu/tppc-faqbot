import { describe, expect, it } from "vitest";
import { truncateText } from "../../shared/text_utils.js";

describe("Unicode-safe Discord text truncation", () => {
  it("preserves text that fits, including accents and emoji", () => {
    expect(truncateText("Flabébé 🦊", 100)).toBe("Flabébé 🦊");
    expect(truncateText("😀", 2)).toBe("😀");
    expect(truncateText("abcdef", 6)).toBe("abcdef");
  });

  it("keeps complete emoji at the truncation boundary", () => {
    expect(truncateText("abc😀tail", 6)).toBe("abc😀…");
    expect(truncateText("abc😀tail", 5)).toBe("abc…");
    expect(truncateText("abc😀tail", 4)).toBe("abc…");
  });

  it("handles tiny budgets without exceeding the requested size", () => {
    expect(truncateText("😀tail", 0)).toBe("");
    expect(truncateText("😀tail", 1)).toBe("…");
    expect(truncateText("😀tail", 2)).toBe("…");
  });

  it("replaces malformed input surrogates without changing valid characters", () => {
    expect(truncateText("a\uD800b\uDC00😀", 100)).toBe("a�b�😀");
    expect(truncateText(null, 100)).toBe("");
  });

  it("stays well-formed and within budget for every cutoff of mixed Unicode text", () => {
    const text = "ᶠₐᶜₑ Flabe\u0301be\u0301 🦊 👩🏽‍💻 family 👨‍👩‍👧‍👦";
    for (let limit = 0; limit <= text.length + 1; limit += 1) {
      const result = truncateText(text, limit);
      expect(result.isWellFormed()).toBe(true);
      expect(result.length).toBeLessThanOrEqual(limit);
    }
  });
});
