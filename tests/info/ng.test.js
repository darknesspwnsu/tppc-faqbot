import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PermissionsBitField } from "discord.js";
import { registerInfoCommands } from "../../info/faq.js";
import { getNgText, setNgText } from "../../db.js";

vi.mock("../../db.js", () => ({ getNgText: vi.fn(), setNgText: vi.fn() }));
vi.mock("tsx/esm/api", () => ({
  tsImport: async () => ({ default: { g1: { users: ["editor"], roles: [] } } }),
}));
vi.mock("../../shared/local_embeddings.js", () => ({
  getDefaultLocalEmbeddingModel: () => "test",
  embedTexts: async texts => texts.map(() => [1]),
}));

const commands = new Map();
const mentionsOff = { parse: [], repliedUser: false };

function makeMessage({ guildId = "g1", user = "viewer", admin = false } = {}) {
  return {
    guildId, guild: { id: guildId }, author: { id: user },
    member: { permissions: new PermissionsBitField(admin ? PermissionsBitField.Flags.Administrator : 0n) },
    reply: vi.fn(), channel: { send: vi.fn() },
  };
}

function responses(message) {
  return [...message.reply.mock.calls, ...message.channel.send.mock.calls].map(([payload]) => payload);
}

function run(cmd, rest, message) {
  return commands.get(cmd)({ cmd, rest, message });
}

describe("NG bulletin", () => {
  beforeAll(() => {
    registerInfoCommands((name, handler, help, options = {}) => {
      commands.set(name, handler);
      for (const alias of options.aliases || []) commands.set(alias, handler);
    });
  });
  beforeEach(() => {
    let text = "";
    getNgText.mockImplementation(async () => text);
    setNgText.mockImplementation(async value => { text = value; });
  });

  it.each([{ admin: true }, { user: "editor" }])("publishes runtime edits from an authorized member and clears both aliases", async identity => {
    const editor = makeMessage(identity);
    const viewer = makeMessage({ guildId: "g2" });
    const text = "First entry\n\n  second entry with indentation\n@everyone <@12345> **notes**";
    await run("!ng", "set\n" + text, editor);
    expect(setNgText).toHaveBeenLastCalledWith(text);
    await run("!ngs", "", viewer);
    expect(responses(viewer)).toEqual([{ content: text, allowedMentions: mentionsOff }]);

    await run("!ngs", "clear", editor);
    expect(setNgText).toHaveBeenLastCalledWith("");
    await run("!ng", "", viewer);
    const last = responses(viewer).at(-1);
    expect(typeof last === "string" ? last : last.content).toMatch(/no .*ng|not .*set|nothing .*set/i);
  });

  it("rejects both write operations from ordinary members", async () => {
    const viewer = makeMessage();
    await run("!ngs", "set replacement", viewer);
    await run("!ng", "clear", viewer);
    expect(setNgText).not.toHaveBeenCalled();
  });

  it("preserves the published text when set has no content or clear has extra arguments", async () => {
    const editor = makeMessage({ admin: true });
    await run("!ng", "set \n  ", editor);
    await run("!ng", "clear the second entry", editor);
    expect(setNgText).not.toHaveBeenCalled();
  });

  it("returns every character of long multiline text within Discord's message limit", async () => {
    const viewer = makeMessage();
    const text = "first line\n\n" + "x".repeat(1991) + "😀" + "y".repeat(2100) + "\nlast line";
    getNgText.mockResolvedValue(text);
    await run("!ng", "", viewer);
    const chunks = responses(viewer);
    expect(chunks.length).toBeGreaterThan(1);
    for (const payload of chunks) {
      expect(payload.content.length).toBeLessThanOrEqual(2000);
      expect(payload.allowedMentions).toEqual(mentionsOff);
    }
    expect(chunks.map(p => p.content).join("")).toBe(text);
  });

  it("reports failed database reads and writes without disclosing the database error", async () => {
    const editor = makeMessage({ admin: true });
    const error = new Error("internal database message");
    getNgText.mockRejectedValue(error);
    setNgText.mockRejectedValue(error);
    await run("!ng", "", editor);
    await run("!ngs", "set new content", editor);
    await run("!ng", "clear", editor);
    const replies = responses(editor);
    expect(replies).toHaveLength(3);
    for (const reply of replies) {
      const text = typeof reply === "string" ? reply : reply.content;
      expect(text).toMatch(/failed|unable|couldn.t|try again|unavailable|could not/i);
      expect(text).not.toContain(error.message);
    }
  });
});
