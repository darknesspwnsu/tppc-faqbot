import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createFaqService, registerInfoCommands } from "../../info/faq.js";

// Use the shipped FAQ corpus and lexical fallback without downloading a model.
vi.mock("../../shared/local_embeddings.js", () => ({
  getDefaultLocalEmbeddingModel: () => "offline",
  embedTexts: async () => [],
}));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: () => false }));
vi.mock("../../info/ng.js", () => ({ registerNg: () => {} }));

describe("v9 release FAQ", () => {
  const faq = createFaqService();
  const handlers = new Map();
  registerInfoCommands((name, handler) => handlers.set(name, handler));

  // Use the example configuration's stricter threshold for short questions.
  beforeAll(() => vi.stubEnv("FAQ_LEXICAL_THRESHOLD", "0.82"));
  afterAll(() => vi.unstubAllEnvs());

  it.each(["v9", "v9 release date", "when was v9 released", "when will v9 be released"])(
    "!faq %s returns the v9 release date",
    async questionRaw => {
      const { best, decision } = await faq.debugMatch({ questionRaw });
      expect(best.entry.id).toBe("proto_v9_release");
      expect(decision.type).toBe("answer");

      const message = { channelId: questionRaw, reply: vi.fn() };
      await handlers.get("!faq")({ message, rest: questionRaw });
      expect(message.reply).toHaveBeenCalledExactlyOnceWith(best.entry.a);
      expect(best.entry.a).toContain("Sunday, December 20, 2026");
    }
  );
});
