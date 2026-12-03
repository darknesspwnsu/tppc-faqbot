import fs from "node:fs/promises";
import path from "node:path";
import { PermissionsBitField } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isAdminOrPrivileged } from "../../auth.js";
import { registerMarketPoll } from "../../tools/marketpoll.js";
import { getMarketPollSettings, iterateMarketPollExportPages } from "../../tools/marketpoll_store.js";

vi.mock("tsx/esm/api", () => ({
  tsImport: async () => ({ default: { "test-guild": { users: ["privileged-user"], roles: ["privileged-role"] } } }),
}));

vi.mock("../../tools/marketpoll_store.js", async importOriginal => ({
  ...(await importOriginal()),
  getMarketPollSettings: vi.fn(),
  iterateMarketPollExportPages: vi.fn(),
}));

const guildId = "123456789012345678";
const admin = PermissionsBitField.Flags.Administrator;
const mib = 1024 * 1024;

function message({ permissions = admin, guild = guildId, user = "user", roles = [] } = {}) {
  return {
    id: "command-id", guildId: guild,
    author: { id: user, send: vi.fn() },
    member: { permissions: new PermissionsBitField(permissions), roles: { cache: new Set(roles) } },
    reply: vi.fn(),
  };
}

function run(message, rest = "export") {
  let handler;
  registerMarketPoll({ expose: entry => { handler = entry.handler; } });
  return handler({ message, rest, cmd: "!marketpoll" });
}

function largeHistory(onReadComplete = () => {}) {
  // Two pages of poll rows that use most of one MySQL TEXT column apiece.
  // A single Discord attachment cannot hold all these rows.
  const storedText = "x".repeat(60_000);
  return (async function* () {
    try {
      for (let offset = 0; offset < 150; offset += 75) {
        yield Array.from({ length: 75 }, (_, n) => ({
          id: String(offset + n + 1), guild_id: guildId, left_assets_json: storedText,
          closed_at_ms: null, score_mode: "exhibition",
        }));
      }
    } finally {
      onReadComplete();
    }
  })();
}

describe("!marketpoll export delivery", () => {
  beforeEach(() => {
    vi.stubEnv("METRICS_ENABLED", "false");
    getMarketPollSettings.mockResolvedValue({ enabled: false });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("denies ordinary members and privileges from a different server before reading or sending", async () => {
    for (const member of [
      message({ permissions: 0n }),
      message({ permissions: 0n, user: "privileged-user" }),
      message({ permissions: 0n, roles: ["privileged-role"] }),
      message({ permissions: 0n, guild: "test-guild", roles: ["unrelated-role"] }),
    ]) {
      await run(member);
      expect(member.reply).toHaveBeenCalledWith(expect.stringMatching(/Only admins and privileged users/));
      expect(member.author.send).not.toHaveBeenCalled();
    }
    const dm = message({ guild: null });
    await run(dm);
    expect(dm.author.send).not.toHaveBeenCalled();
    expect(iterateMarketPollExportPages).not.toHaveBeenCalled();
  });

  it.each([
    ["Administrator", {}],
    ["server manager", { permissions: PermissionsBitField.Flags.ManageGuild }],
    ["configured user", { guild: "test-guild", user: "privileged-user", permissions: 0n }],
    ["configured role", { guild: "test-guild", roles: ["privileged-role"], permissions: 0n }],
  ])("allows the standard %s access to export and its help entry", async (_label, options) => {
    const member = message(options);
    expect(isAdminOrPrivileged(member)).toBe(true);
    iterateMarketPollExportPages.mockReturnValue([]);
    await run(member, "help");
    expect(member.reply).toHaveBeenLastCalledWith(expect.stringContaining("marketpoll export"));
    await run(member);
    expect(iterateMarketPollExportPages).toHaveBeenCalledExactlyOnceWith({ guildId: member.guildId });
    expect(member.author.send).toHaveBeenCalledOnce();
    expect(member.reply).toHaveBeenLastCalledWith(expect.stringContaining("Sent all 0 MarketPoll records"));
  });

  it("does not advertise staff-only export to an ordinary member", async () => {
    const member = message({ permissions: 0n });
    await run(member, "help");
    expect(member.reply.mock.lastCall[0]).not.toContain("marketpoll export");
    expect(iterateMarketPollExportPages).not.toHaveBeenCalled();
    expect(member.author.send).not.toHaveBeenCalled();
  });

  it.each([
    ["export 2026-03-08", "2026-03-08T05:00:00Z", "2026-03-09T04:00:00Z"],
    ["export 2026-10-31 2026-11-01", "2026-10-31T04:00:00Z", "2026-11-02T05:00:00Z"],
  ])("reads exactly the requested TPPC calendar days for %s", async (command, start, afterEnd) => {
    const member = message();
    iterateMarketPollExportPages.mockReturnValue([]);
    await run(member, command);
    expect(iterateMarketPollExportPages).toHaveBeenCalledWith({
      guildId, startMs: Date.parse(start), endExclusiveMs: Date.parse(afterEnd),
    });
    expect(member.author.send).toHaveBeenCalledOnce();
  });

  it("rejects invalid or reversed dates and extra arguments before a database read", async () => {
    for (const args of ["2026-02-29", "2026-12-31 2026-01-01", "2026-01-01 2026-01-02 2026-01-03", "<@another-user>"]) {
      const member = message();
      await run(member, "export " + args);
      expect(member.reply).toHaveBeenCalledWith(expect.stringContaining("YYYY-MM-DD"));
      expect(member.author.send).not.toHaveBeenCalled();
    }
    expect(iterateMarketPollExportPages).not.toHaveBeenCalled();
  });

  it("delivers every row for the requesting server in sequential DMs while polling is paused", async () => {
    const member = message();
    let snapshotClosed = false;
    iterateMarketPollExportPages.mockReturnValue(largeHistory(() => { snapshotClosed = true; }));
    const files = [], ids = [];
    let overlap = false, inflight = false;
    member.author.send.mockImplementation(async ({ files: [file] }) => {
      if (inflight) overlap = true;
      inflight = true;
      const bytes = await fs.readFile(file.attachment);
      files.push({ path: file.attachment, size: bytes.length, snapshotClosed });
      ids.push(...bytes.toString("utf8").trimEnd().split("\r\n").slice(1).map(line => Number(line.split(",", 1)[0].replaceAll('"', ""))));
      inflight = false;
    });
    await run(member);
    expect(iterateMarketPollExportPages).toHaveBeenCalledWith({ guildId });
    expect(files).toHaveLength(2);
    expect(files.every(f => f.size <= 8 * mib && f.snapshotClosed)).toBe(true);
    expect(overlap).toBe(false);
    expect(ids).toEqual(Array.from({ length: 150 }, (_, i) => i + 1));
    expect(member.reply).toHaveBeenCalledWith(expect.stringMatching(/150.*DM.*2.*(CSV|file)/i));
    for (const file of files) await expect(fs.stat(path.dirname(file.path))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports exactly how many parts were delivered after a later upload fails", async () => {
    const member = message();
    iterateMarketPollExportPages.mockReturnValue(largeHistory());
    member.author.send.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("unavailable"));
    await run(member);
    expect(member.reply).toHaveBeenCalledWith(expect.stringMatching(/incomplete.*1 of 2/i));
    const file = member.author.send.mock.calls[1][0].files[0].attachment;
    await expect(fs.stat(path.dirname(file))).rejects.toMatchObject({ code: "ENOENT" });
    expect(member.reply.mock.calls.every(([reply]) => typeof reply === "string")).toBe(true);
  });

  it("withholds partial files when the database read fails and allows a retry", async () => {
    const member = message();
    iterateMarketPollExportPages.mockReturnValueOnce((async function* () {
      yield* largeHistory();
      throw new Error("test database read failed");
    })());
    iterateMarketPollExportPages.mockReturnValueOnce([]);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await run(member);
      expect(member.reply).toHaveBeenCalledWith(expect.stringMatching(/prepare.*export.*try again/i));
      expect(member.author.send).not.toHaveBeenCalled();
      await run(member);
      expect(member.author.send).toHaveBeenCalledOnce();
    } finally {
      errorLog.mockRestore();
    }
  });

  it("cleans up a blocked DM and permits a fresh export for the same server", async () => {
    const member = message();
    iterateMarketPollExportPages.mockImplementation(() => []);
    member.author.send.mockRejectedValueOnce(Object.assign(new Error("Cannot send messages to this user"), { code: 50007 }));
    await run(member);
    expect(member.reply).toHaveBeenCalledWith(expect.stringMatching(/direct messages/i));
    const failed = member.author.send.mock.calls[0][0].files[0].attachment;
    await expect(fs.stat(path.dirname(failed))).rejects.toMatchObject({ code: "ENOENT" });
    await run(member);
    expect(member.reply).toHaveBeenLastCalledWith(expect.stringMatching(/0 MarketPoll records.*1 CSV file/i));
    expect(iterateMarketPollExportPages).toHaveBeenCalledTimes(2);
  });
});
