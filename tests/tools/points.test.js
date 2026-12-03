import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: vi.fn() }));
vi.mock("../../shared/logger.js", () => ({ logger: { error: vi.fn(), serializeError: err => ({ message: err.message }) } }));
vi.mock("../../tools/points_store.js", () => ({
  PointsError: class PointsError extends Error {},
  walletBalance: vi.fn(), adjustPoints: vi.fn(), transferPoints: vi.fn(), listPointAdjustments: vi.fn(),
}));

import { registerPoints } from "../../tools/points.js";
import { isAdminOrPrivileged } from "../../auth.js";
import { logger } from "../../shared/logger.js";
import * as store from "../../tools/points_store.js";

function setup() {
  const definitions = {};
  registerPoints({ expose: def => { definitions[def.name] = def; } });
  const message = {
    guildId: "g1", author: { id: "999" }, reply: vi.fn(),
    guild: { members: { fetch: vi.fn(async ({ user }) => ({ id: user, user: { id: user, bot: false } })) } },
  };
  return {
    definitions, message,
    run: rest => definitions.points.handler({ message, rest, cmd: "?points" }),
    admin: rest => definitions.pointsadmin.handler({ message, rest, cmd: "?pointsadmin" }),
    content: () => message.reply.mock.lastCall[0].content,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  isAdminOrPrivileged.mockReturnValue(false);
  store.walletBalance.mockResolvedValue(50);
  store.adjustPoints.mockResolvedValue({ balance: 70 });
  store.transferPoints.mockResolvedValue({ amount: 20, fromBalance: 30, toBalance: 70 });
  store.listPointAdjustments.mockResolvedValue([]);
});

describe("shared wallet balance command", () => {
  it("exposes a public balance command and hides staff management from public help", () => {
    const { definitions } = setup();
    expect(definitions.points).toMatchObject({ logicalId: "points.main", opts: { helpTier: "normal" } });
    expect(definitions.pointsadmin).toMatchObject({ logicalId: "points.admin", opts: { admin: true } });
  });

  it.each(["", "balance"])("shows the invoking member's shared wallet with %j", async rest => {
    const fixture = setup();
    await fixture.run(rest);
    expect(store.walletBalance).toHaveBeenCalledExactlyOnceWith("g1", "999");
    expect(fixture.content()).toContain("**50 points**");
    expect(fixture.content()).toContain("Loot, trivia, and scramble all earn these points");
    expect(fixture.message.reply.mock.lastCall[0].allowedMentions).toEqual({ parse: [], repliedUser: false });
  });

  it("uses the active command prefix in help and does not treat mentions as balance targets", async () => {
    const fixture = setup();
    await fixture.run("<@123>");
    expect(fixture.content()).toContain("`?points balance`");
    expect(store.walletBalance).not.toHaveBeenCalled();
  });

  it("prevents balance reads and staff writes in direct messages", async () => {
    const fixture = setup();
    fixture.message.guildId = null;
    isAdminOrPrivileged.mockReturnValue(true);
    await fixture.run("");
    await fixture.admin("credit 123 10 Contest prize");
    expect(fixture.content()).toContain("in a server");
    expect(store.walletBalance).not.toHaveBeenCalled();
    expect(store.adjustPoints).not.toHaveBeenCalled();
    expect(fixture.message.guild.members.fetch).not.toHaveBeenCalled();
  });
});

describe("staff wallet adjustments", () => {
  it.each(["credit 123 10 Contest", "debit 123 10 Penalty", "transfer 123 456 all Recovery", "history 123"])("gates %s behind staff authorization", async command => {
    const fixture = setup();
    await fixture.admin(command);
    expect(fixture.content()).toContain("do not have permission");
    expect(store.adjustPoints).not.toHaveBeenCalled();
    expect(store.transferPoints).not.toHaveBeenCalled();
    expect(store.listPointAdjustments).not.toHaveBeenCalled();
    expect(fixture.message.guild.members.fetch).not.toHaveBeenCalled();
  });

  it.each(["credit", "debit"])("%ss wallet points for a current member with an audit reason", async action => {
    const fixture = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    await fixture.admin(`${action} <@!123> 20 Contest adjustment`);
    expect(fixture.message.guild.members.fetch).toHaveBeenCalledExactlyOnceWith({ user: "123", force: true });
    expect(store.adjustPoints).toHaveBeenCalledExactlyOnceWith({
      guildId: "g1", actorId: "999", userId: "123", amount: 20, action, reason: "Contest adjustment",
    });
    expect(fixture.content()).toContain("Wallet balance: **70 points**");
    expect(fixture.message.reply.mock.lastCall[0].allowedMentions.parse).toEqual([]);
  });

  it.each(["0", "-1", "1.5", "1e3", "1000001", "99999999999999999999", "all"])("rejects invalid adjustment amount %s before member lookup or mutation", async amount => {
    const fixture = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    await fixture.admin(`credit 123 ${amount} Contest`);
    expect(fixture.content()).toContain("whole points amount");
    expect(fixture.message.guild.members.fetch).not.toHaveBeenCalled();
    expect(store.adjustPoints).not.toHaveBeenCalled();
  });

  it.each(["credit invalid 10 Contest", "debit <@&123> 10 Penalty", "transfer 123 @User 10 Recovery"])("rejects invalid member identifiers in %s", async command => {
    const fixture = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    await fixture.admin(command);
    expect(fixture.content()).toContain("member mention or numeric user ID");
    expect(store.adjustPoints).not.toHaveBeenCalled();
    expect(store.transferPoints).not.toHaveBeenCalled();
  });

  it("requires a reason and caps its stored length", async () => {
    const fixture = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    for (const command of ["credit 123 10", `credit 123 10 ${"a".repeat(501)}`, "transfer 123 456 all"]) {
      await fixture.admin(command);
    }
    expect(store.adjustPoints).not.toHaveBeenCalled();
    expect(store.transferPoints).not.toHaveBeenCalled();
    expect(fixture.message.guild.members.fetch).not.toHaveBeenCalled();
  });

  it("does not credit a mistyped or departed target account", async () => {
    const fixture = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    fixture.message.guild.members.fetch.mockRejectedValue({ code: 10007 });
    await fixture.admin("credit 123 10 Contest");
    expect(fixture.content()).toContain("not in this server");
    expect(store.adjustPoints).not.toHaveBeenCalled();
  });

  it("rejects bot accounts as targets", async () => {
    const fixture = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    fixture.message.guild.members.fetch.mockResolvedValue({ user: { bot: true } });
    await fixture.admin("transfer 123 456 all Recovery");
    expect(fixture.content()).toContain("Choose a human member");
    expect(store.transferPoints).not.toHaveBeenCalled();
  });

  it("transfers a former member's full balance to a current member without fetching the old account", async () => {
    const fixture = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    await fixture.admin("transfer 123 <@456> all Hacked account recovery");
    expect(fixture.message.guild.members.fetch).toHaveBeenCalledExactlyOnceWith({ user: "456", force: true });
    expect(store.transferPoints).toHaveBeenCalledExactlyOnceWith({
      guildId: "g1", actorId: "999", fromUserId: "123", toUserId: "456", amount: "all", reason: "Hacked account recovery",
    });
    expect(fixture.content()).toContain("Transferred **20 points**");
    expect(fixture.content()).toContain("Source balance: **30**; destination balance: **70**");
  });

  it("supports an exact transfer amount and uses the invoking server", async () => {
    const fixture = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    fixture.message.guildId = "g2";
    await fixture.admin("transfer 123 456 15 Contest correction");
    expect(store.transferPoints).toHaveBeenCalledWith(expect.objectContaining({ guildId: "g2", amount: 15 }));
  });

  it("rejects transferring points to the same account", async () => {
    const fixture = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    await fixture.admin("transfer 123 <@123> all Recovery");
    expect(fixture.content()).toContain("two different accounts");
    expect(store.transferPoints).not.toHaveBeenCalled();
    expect(fixture.message.guild.members.fetch).not.toHaveBeenCalled();
  });

  it("surfaces store validation without pretending a debit succeeded", async () => {
    const fixture = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    store.adjustPoints.mockRejectedValue(new store.PointsError("This wallet has insufficient points."));
    await fixture.admin("debit 123 100 Penalty");
    expect(fixture.content()).toBe("This wallet has insufficient points.");
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("handles unexpected storage failures without exposing database details", async () => {
    const fixture = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    store.adjustPoints.mockRejectedValue(new Error("database credentials or internals"));
    await fixture.admin("credit 123 10 Contest");
    expect(fixture.content()).toContain("Check the balance and history before retrying");
    expect(fixture.content()).not.toContain("database credentials");
    expect(logger.error).toHaveBeenCalledOnce();
  });
});

describe("staff points history", () => {
  it("shows the latest adjustments for an old account without requiring membership", async () => {
    const fixture = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    store.listPointAdjustments.mockResolvedValue([
      { action: "transfer_out", actor_id: "999", counterparty_id: "456", amount: 20, reason: "Hacked account recovery", created_at: new Date("2026-12-02T12:00:00Z") },
      { action: "credit", actor_id: "999", amount: 10, reason: "Contest prize", created_at: new Date("2026-12-01T12:00:00Z") },
    ]);
    await fixture.admin("history 123");
    expect(store.listPointAdjustments).toHaveBeenCalledExactlyOnceWith("g1", "123", 10);
    expect(fixture.message.guild.members.fetch).not.toHaveBeenCalled();
    expect(fixture.content()).toContain("−20 transfer out by <@999>; to <@456>");
    expect(fixture.content()).toContain("Contest prize");
    expect(fixture.message.reply.mock.lastCall[0].allowedMentions.parse).toEqual([]);
  });

  it("escapes formatting and bounds history below Discord's message limit", async () => {
    const fixture = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    store.listPointAdjustments.mockResolvedValue(Array.from({ length: 10 }, () => ({
      action: "transfer_in", actor_id: "9".repeat(32), counterparty_id: "8".repeat(32), amount: Number.MAX_SAFE_INTEGER,
      reason: "**@everyone**\n".repeat(35), created_at: new Date("2026-12-02T12:00:00Z"),
    })));
    await fixture.admin("history 123");
    expect(fixture.content().length).toBeLessThan(2000);
    expect(fixture.content()).toContain("\\*\\*");
    expect(fixture.content()).not.toContain("\n**@everyone**");
  });

  it("reports an empty history clearly", async () => {
    const fixture = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    await fixture.admin("history 123");
    expect(fixture.content()).toContain("No staff adjustments yet");
  });
});
