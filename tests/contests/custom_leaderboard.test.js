import { beforeEach, describe, it, expect, vi } from "vitest";

const mocks = vi.hoisted(() => ({ execute: vi.fn(), isAdmin: vi.fn() }));
vi.mock("../../db.js", () => ({ getDb: () => ({ execute: mocks.execute }) }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: mocks.isAdmin }));

import { __testables, registerCustomLeaderboards } from "../../contests/custom_leaderboard.js";

const { parseScoreUpdates, aggregateScoreUpdates, extractTokens, buildHelpText, parseParticipantList } =
  __testables;

describe("custom leaderboard parsing", () => {
  it("builds help text for customlb help", () => {
    const help = buildHelpText();
    expect(help).toContain("!customlb create");
    expect(help).toContain("!customlb list");
    expect(help).toContain("!customlb score update");
  });

  it("extracts tokens with quotes and mentions", () => {
    const tokens = extractTokens('"The Triassic" @User1 trainer2');
    expect(tokens).toEqual(["The Triassic", "@User1", "trainer2"]);
  });

  it("extracts tokens with commas", () => {
    const tokens = extractTokens('Haunter, "The Triassic", trainer2');
    expect(tokens).toEqual(["Haunter", "The Triassic", "trainer2"]);
  });

  it("rejects participant names that exceed the limit", async () => {
    const longName = "a".repeat(129);
    const parsed = await parseParticipantList(longName, { client: {} });
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("Participant name");
  });

  it("accepts update entries without explicit sign", () => {
    const parsed = parseScoreUpdates("user1 1 user2 +2 user3 -1");
    expect(parsed.ok).toBe(true);
    expect(parsed.items).toEqual([
      { name: "user1", value: 1 },
      { name: "user2", value: 2 },
      { name: "user3", value: -1 },
    ]);
  });

  it("rejects odd token counts", () => {
    const parsed = parseScoreUpdates("user1 3 user2");
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("name and a score");
  });

  it("rejects invalid score entries", () => {
    const parsed = parseScoreUpdates("user1 abc");
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("Invalid score");
  });

  it("parses comma-separated score entries", () => {
    const parsed = parseScoreUpdates('Haunter +1, "The Triassic" -2');
    expect(parsed.ok).toBe(true);
    expect(parsed.items).toEqual([
      { name: "Haunter", value: 1 },
      { name: "The Triassic", value: -2 },
    ]);
  });

  it("aggregates duplicate updates", () => {
    const entry = { id: 1, name: "User1", participantType: "text", participantKey: "user1", score: 5 };
    const aggregated = aggregateScoreUpdates([
      { entry, delta: 1 },
      { entry, delta: 2 },
    ]);
    expect(aggregated).toEqual([{ entry, delta: 3 }]);
  });
});

describe("custom leaderboard directory", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isAdmin.mockReturnValue(true);
  });

  async function showDirectory(rows) {
    mocks.execute.mockResolvedValueOnce([rows]);
    let handler;
    const register = (_name, next) => { handler = next; };
    register.component = vi.fn();
    registerCustomLeaderboards(register);
    const message = { guildId: "g1", author: { id: "123" }, reply: vi.fn() };
    await handler({ message, rest: "list" });
    return message.reply.mock.lastCall?.[0];
  }

  it("shows the board directory in an unranked embed with names and metrics", async () => {
    const reply = await showDirectory([{ id: 1, name: "Test **board**", metric: "Wins", host_id: "123" }]);
    expect(reply.embeds[0]).toMatchObject({
      title: "🏆 Custom leaderboards",
      description: "1 active leaderboard\n\n• Test \\*\\*board\\*\\* — **Wins**",
      footer: { text: "Custom leaderboards · This server" },
    });
    expect(reply.allowedMentions).toEqual({ parse: [], repliedUser: false });
  });

  it("keeps the empty directory in the same embed layout", async () => {
    const reply = await showDirectory([]);
    expect(reply.embeds[0].description).toContain("No custom leaderboards found.");
    expect(reply.embeds[0].description).toContain("!customlb create");
  });

  it("keeps the directory restricted to staff", async () => {
    mocks.isAdmin.mockReturnValue(false);
    expect(await showDirectory([])).toBeUndefined();
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});
