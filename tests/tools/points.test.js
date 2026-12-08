import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageFlags } from "discord.js";

vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: vi.fn() }));
vi.mock("../../shared/logger.js", () => ({ logger: { error: vi.fn(), serializeError: err => ({ message: err.message }) } }));
vi.mock("../../tools/points_store.js", () => ({
  PointsError: class PointsError extends Error {},
  walletBalance: vi.fn(), adjustPoints: vi.fn(), setPoints: vi.fn(), transferPoints: vi.fn(), listPointAdjustments: vi.fn(),
}));

import { registerPoints } from "../../tools/points.js";
import { isAdminOrPrivileged } from "../../auth.js";
import { logger } from "../../shared/logger.js";
import * as store from "../../tools/points_store.js";
import { COMMAND_CHANNEL_POLICY_BY_GUILD, SLASH_EXPOSURE_BY_GUILD } from "../../configs/command_exposure.js";

const originalChannelPolicy = COMMAND_CHANNEL_POLICY_BY_GUILD.g1;
const originalSlashExposure = SLASH_EXPOSURE_BY_GUILD.g1;

function setup(sub = "add", values = {}) {
  const definitions = {};
  const expose = vi.fn();
  registerPoints({ expose, slash: (def, handler, opts) => { definitions[def.name] = { def, handler, opts }; } });
  const inputs = { user: sub === "balance" ? null : "123", amount: 20, reason: "Contest adjustment", from: "123", to: "456", ...values };
  const interaction = {
    guildId: "g1", channelId: "c1", user: { id: "999" }, deferred: false, replied: false,
    deferReply: vi.fn(async () => { interaction.deferred = true; }), editReply: vi.fn(), reply: vi.fn(),
    guild: { members: { fetch: vi.fn(async ({ user }) => ({ id: user, user: { id: user, bot: false } })) } },
    options: {
      getSubcommand: vi.fn(() => sub),
      getUser: vi.fn(name => inputs[name] == null ? null : { id: inputs[name] }),
      getInteger: vi.fn(name => inputs[name]),
      getString: vi.fn(name => inputs[name]),
    },
  };
  const payload = () => interaction.editReply.mock.lastCall?.[0] || interaction.reply.mock.lastCall?.[0];
  const embed = () => payload().embeds[0].toJSON();
  return {
    definitions, interaction, expose, payload, embed,
    balance: () => definitions.balance.handler({ interaction }),
    admin: () => definitions.currency.handler({ interaction }),
    content: () => `${embed().title}\n${embed().description}`,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("ALLOWED_CHANNEL_IDS", "");
  isAdminOrPrivileged.mockReturnValue(false);
  store.walletBalance.mockResolvedValue(1250);
  store.adjustPoints.mockResolvedValue({ balance: 70 });
  store.setPoints.mockResolvedValue({ balance: 0, previousBalance: 50, delta: -50 });
  store.transferPoints.mockResolvedValue({ amount: 20, fromBalance: 30, toBalance: 70 });
  store.listPointAdjustments.mockResolvedValue([]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (originalChannelPolicy === undefined) delete COMMAND_CHANNEL_POLICY_BY_GUILD.g1;
  else COMMAND_CHANNEL_POLICY_BY_GUILD.g1 = originalChannelPolicy;
  if (originalSlashExposure === undefined) delete SLASH_EXPOSURE_BY_GUILD.g1;
  else SLASH_EXPOSURE_BY_GUILD.g1 = originalSlashExposure;
});

describe("slash wallet command visibility", () => {
  it("registers only slash commands with correct schemas and staff metadata", () => {
    const { definitions, expose } = setup();
    expect(expose).not.toHaveBeenCalled();
    expect(Object.keys(definitions)).toEqual(["balance", "currency"]);
    expect(definitions.balance.def).toMatchObject({ name: "balance", dm_permission: false });
    expect(definitions.balance.def.options).toEqual([expect.objectContaining({ name: "user", type: 6, required: false })]);
    expect(definitions.currency.opts).toMatchObject({ admin: true });
    const subs = definitions.currency.def.options;
    expect(subs.map(sub => sub.name)).toEqual(["add", "remove", "set", "transfer", "history"]);
    for (const name of ["add", "remove", "set"]) {
      const options = subs.find(sub => sub.name === name).options;
      expect(options.map(option => option.name)).toEqual(["user", "amount", "reason"]);
      expect(options.find(option => option.name === "amount")).toMatchObject({ type: 4, min_value: name === "set" ? 0 : 1, max_value: 1_000_000, required: true });
      expect(options.find(option => option.name === "reason")).toMatchObject({ min_length: 1, max_length: 500, required: true });
    }
    expect(definitions.currency.def.default_member_permissions).toBeUndefined();
  });

  it("shows the invoking member's wallet in a private card after acknowledging", async () => {
    const fixture = setup("balance");
    await fixture.balance();
    expect(fixture.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(store.walletBalance).toHaveBeenCalledExactlyOnceWith("g1", "999");
    expect(fixture.interaction.deferReply.mock.invocationCallOrder[0]).toBeLessThan(store.walletBalance.mock.invocationCallOrder[0]);
    expect(fixture.content()).toContain("Your wallet");
    expect(fixture.content()).toContain("**1,250 points**");
    expect(fixture.content()).toContain("loot, trivia, and scramble");
    expect(fixture.payload().allowedMentions.parse).toEqual([]);
  });

  it("lets an ordinary member explicitly select their own wallet", async () => {
    const fixture = setup("balance", { user: "999" });
    await fixture.balance();
    expect(fixture.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(store.walletBalance).toHaveBeenCalledExactlyOnceWith("g1", "999");
    expect(fixture.content()).toContain("Your wallet");
  });

  it("privately rejects an ordinary member targeting someone else before reading their wallet", async () => {
    const fixture = setup("balance", { user: "123" });
    await fixture.balance();
    expect(fixture.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(fixture.content()).toContain("You can only view your own balance");
    expect(store.walletBalance).not.toHaveBeenCalled();
    expect(fixture.interaction.guild.members.fetch).not.toHaveBeenCalled();
  });

  it("shows a staff-selected wallet privately within the invoking server without changing points", async () => {
    const fixture = setup("balance", { user: "123" });
    fixture.interaction.guildId = "g2";
    isAdminOrPrivileged.mockReturnValue(true);
    await fixture.balance();
    expect(fixture.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(store.walletBalance).toHaveBeenCalledExactlyOnceWith("g2", "123");
    expect(fixture.content()).toContain("Member wallet\n<@123>\n**1,250 points**");
    expect(fixture.payload().allowedMentions.parse).toEqual([]);
    expect(store.adjustPoints).not.toHaveBeenCalled();
    expect(store.setPoints).not.toHaveBeenCalled();
    expect(store.transferPoints).not.toHaveBeenCalled();
  });

  it("rejects direct-message balance reads and staff writes", async () => {
    const fixture = setup();
    fixture.interaction.guildId = null;
    isAdminOrPrivileged.mockReturnValue(true);
    await fixture.balance();
    await fixture.admin();
    expect(fixture.content()).toContain("in a server");
    expect(store.walletBalance).not.toHaveBeenCalled();
    expect(store.adjustPoints).not.toHaveBeenCalled();
    expect(fixture.interaction.guild.members.fetch).not.toHaveBeenCalled();
  });

  it("does not change money when private acknowledgement fails", async () => {
    const fixture = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    fixture.interaction.deferReply.mockRejectedValue(new Error("Discord unavailable"));
    await expect(fixture.admin()).rejects.toThrow("Discord unavailable");
    expect(store.adjustPoints).not.toHaveBeenCalled();
    expect(fixture.interaction.guild.members.fetch).not.toHaveBeenCalled();
  });

  it("checks the current bot channel allowlist before reads or staff writes", async () => {
    const fixture = setup();
    vi.stubEnv("ALLOWED_CHANNEL_IDS", "different-channel");
    isAdminOrPrivileged.mockReturnValue(true);
    await fixture.balance();
    await fixture.admin();
    expect(fixture.content()).toContain("bot-enabled channel");
    expect(fixture.interaction.deferReply).not.toHaveBeenCalled();
    expect(fixture.payload().flags).toBe(MessageFlags.Ephemeral);
    expect(store.walletBalance).not.toHaveBeenCalled();
    expect(store.adjustPoints).not.toHaveBeenCalled();
  });
});

describe("shop-only balance channel rules", () => {
  function restrictShop() {
    COMMAND_CHANNEL_POLICY_BY_GUILD.g1 = {
      "shop.main": { allow: ["shop-channel"], allowAdminBypass: true },
      "points.main": { allow: ["shop-channel"], allowAdminBypass: true },
    };
  }

  it("rejects an ordinary balance request outside the shop channel before reading the wallet", async () => {
    restrictShop();
    const fixture = setup();
    await fixture.balance();
    expect(fixture.content()).toContain("not available in this channel");
    expect(fixture.payload().flags).toBe(MessageFlags.Ephemeral);
    expect(fixture.interaction.deferReply).not.toHaveBeenCalled();
    expect(store.walletBalance).not.toHaveBeenCalled();
  });

  it("shows an ordinary member's balance privately inside the configured shop channel", async () => {
    restrictShop();
    const fixture = setup("balance");
    fixture.interaction.channelId = "shop-channel";
    vi.stubEnv("ALLOWED_CHANNEL_IDS", "shop-channel");
    await fixture.balance();
    expect(fixture.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(store.walletBalance).toHaveBeenCalledExactlyOnceWith("g1", "999");
    expect(fixture.content()).toContain("**1,250 points**");
  });

  it("lets privileged staff check their balance outside the shop and global channel lists", async () => {
    restrictShop();
    const fixture = setup("balance");
    isAdminOrPrivileged.mockReturnValue(true);
    vi.stubEnv("ALLOWED_CHANNEL_IDS", "shop-channel");
    await fixture.balance();
    expect(fixture.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(store.walletBalance).toHaveBeenCalledExactlyOnceWith("g1", "999");
    expect(fixture.content()).toContain("Your wallet");
  });

  it("lets privileged staff check another wallet privately outside the shop and global channel lists", async () => {
    restrictShop();
    const fixture = setup("balance", { user: "123" });
    isAdminOrPrivileged.mockReturnValue(true);
    vi.stubEnv("ALLOWED_CHANNEL_IDS", "shop-channel");
    await fixture.balance();
    expect(fixture.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(store.walletBalance).toHaveBeenCalledExactlyOnceWith("g1", "123");
    expect(fixture.content()).toContain("Member wallet");
  });

  it("keeps currency management public and available outside the shop channel when globally allowed", async () => {
    restrictShop();
    const fixture = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    vi.stubEnv("ALLOWED_CHANNEL_IDS", "c1");
    await fixture.admin();
    expect(fixture.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({});
    expect(store.adjustPoints).toHaveBeenCalledExactlyOnceWith({
      guildId: "g1", actorId: "999", userId: "123", amount: 20, action: "credit", reason: "Contest adjustment",
    });
    expect(fixture.content()).toContain("Reason: Contest adjustment");
  });

  it("does not give currency management the new shop-only global-channel bypass", async () => {
    restrictShop();
    const fixture = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    vi.stubEnv("ALLOWED_CHANNEL_IDS", "shop-channel");
    await fixture.admin();
    expect(fixture.content()).toContain("bot-enabled channel");
    expect(fixture.payload().flags).toBe(MessageFlags.Ephemeral);
    expect(fixture.interaction.deferReply).not.toHaveBeenCalled();
    expect(fixture.interaction.guild.members.fetch).not.toHaveBeenCalled();
    expect(store.adjustPoints).not.toHaveBeenCalled();
  });

  it("does not let staff bypass disabled balance exposure", async () => {
    restrictShop();
    const fixture = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    SLASH_EXPOSURE_BY_GUILD.g1 = { balance: "off" };
    await fixture.balance();
    expect(fixture.content()).toContain("not available in this server");
    expect(fixture.payload().flags).toBe(MessageFlags.Ephemeral);
    expect(fixture.interaction.deferReply).not.toHaveBeenCalled();
    expect(store.walletBalance).not.toHaveBeenCalled();
  });
});

describe("public staff currency controls", () => {
  it.each(["add", "remove", "set", "transfer", "history"])("gates /currency %s behind staff authorization", async sub => {
    const fixture = setup(sub);
    await fixture.admin();
    expect(fixture.content()).toContain("do not have permission");
    expect(fixture.payload().flags).toBe(MessageFlags.Ephemeral);
    expect(fixture.interaction.deferReply).not.toHaveBeenCalled();
    expect(store.adjustPoints).not.toHaveBeenCalled();
    expect(store.setPoints).not.toHaveBeenCalled();
    expect(store.transferPoints).not.toHaveBeenCalled();
    expect(store.listPointAdjustments).not.toHaveBeenCalled();
    expect(fixture.interaction.guild.members.fetch).not.toHaveBeenCalled();
  });

  it.each([["add", "credit"], ["remove", "debit"]])("%ss points with a current member and audit reason", async (sub, action) => {
    const fixture = setup(sub);
    isAdminOrPrivileged.mockReturnValue(true);
    await fixture.admin();
    expect(fixture.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({});
    expect(fixture.interaction.guild.members.fetch).toHaveBeenCalledExactlyOnceWith({ user: "123", force: true });
    expect(store.adjustPoints).toHaveBeenCalledExactlyOnceWith({ guildId: "g1", actorId: "999", userId: "123", amount: 20, action, reason: "Contest adjustment" });
    expect(fixture.content()).toContain("Wallet balance: **70 points**");
    expect(fixture.content()).toContain("Reason: Contest adjustment");
    expect(fixture.payload().allowedMentions.parse).toEqual([]);
  });

  it("sets an exact zero balance and shows the old and new balances publicly with the reason", async () => {
    const fixture = setup("set", { amount: 0, reason: "Balance correction" });
    isAdminOrPrivileged.mockReturnValue(true);
    await fixture.admin();
    expect(fixture.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({});
    expect(store.setPoints).toHaveBeenCalledExactlyOnceWith({ guildId: "g1", actorId: "999", userId: "123", amount: 0, reason: "Balance correction" });
    expect(store.adjustPoints).not.toHaveBeenCalled();
    expect(fixture.content()).toContain("**50 → 0 points**");
    expect(fixture.content()).toContain("Reason: Balance correction");
  });

  it.each([0, -1, 1.5, 1_000_001, Number.MAX_SAFE_INTEGER + 1, NaN, "all"])("rejects invalid add amount %s before member lookup or mutation", async amount => {
    const fixture = setup("add", { amount });
    isAdminOrPrivileged.mockReturnValue(true);
    await fixture.admin();
    expect(fixture.content()).toContain("whole points amount");
    expect(fixture.interaction.guild.members.fetch).not.toHaveBeenCalled();
    expect(store.adjustPoints).not.toHaveBeenCalled();
  });

  it.each([-1, 1.5, 1_000_001])("rejects invalid set balance %s before mutation", async amount => {
    const fixture = setup("set", { amount });
    isAdminOrPrivileged.mockReturnValue(true);
    await fixture.admin();
    expect(store.setPoints).not.toHaveBeenCalled();
    expect(fixture.interaction.guild.members.fetch).not.toHaveBeenCalled();
  });

  it.each(["", " ", "x".repeat(501)])("requires a bounded reason", async reason => {
    const fixture = setup("add", { reason });
    isAdminOrPrivileged.mockReturnValue(true);
    await fixture.admin();
    expect(store.adjustPoints).not.toHaveBeenCalled();
    expect(fixture.interaction.guild.members.fetch).not.toHaveBeenCalled();
  });

  it("rejects a missing or departed target account", async () => {
    const fixture = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    fixture.interaction.guild.members.fetch.mockRejectedValue({ code: 10007 });
    await fixture.admin();
    expect(fixture.content()).toContain("not in this server");
    expect(store.adjustPoints).not.toHaveBeenCalled();
  });

  it("rejects bot accounts as targets", async () => {
    const fixture = setup("set");
    isAdminOrPrivileged.mockReturnValue(true);
    fixture.interaction.guild.members.fetch.mockResolvedValue({ user: { bot: true } });
    await fixture.admin();
    expect(fixture.content()).toContain("Choose a human member");
    expect(store.setPoints).not.toHaveBeenCalled();
  });

  it("transfers a former member's entire wallet to a current member", async () => {
    const fixture = setup("transfer", { from: "<@!123>", amount: "all", reason: "Hacked account recovery" });
    isAdminOrPrivileged.mockReturnValue(true);
    await fixture.admin();
    expect(fixture.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({});
    expect(fixture.interaction.guild.members.fetch).toHaveBeenCalledExactlyOnceWith({ user: "456", force: true });
    expect(store.transferPoints).toHaveBeenCalledExactlyOnceWith({ guildId: "g1", actorId: "999", fromUserId: "123", toUserId: "456", amount: "all", reason: "Hacked account recovery" });
    expect(fixture.content()).toContain("**20 points** moved");
    expect(fixture.content()).toContain("Source balance: **30**");
    expect(fixture.content()).toContain("Reason: Hacked account recovery");
  });

  it("supports an exact transfer amount and scopes it to the invoking server", async () => {
    const fixture = setup("transfer", { amount: "15" });
    fixture.interaction.guildId = "g2";
    isAdminOrPrivileged.mockReturnValue(true);
    await fixture.admin();
    expect(store.transferPoints).toHaveBeenCalledWith(expect.objectContaining({ guildId: "g2", amount: 15 }));
  });

  it.each(["invalid", "<@&123>"])("rejects invalid source account %s", async from => {
    const fixture = setup("transfer", { from });
    isAdminOrPrivileged.mockReturnValue(true);
    await fixture.admin();
    expect(fixture.content()).toContain("member mention or numeric user ID");
    expect(store.transferPoints).not.toHaveBeenCalled();
  });

  it("rejects same-account transfers before storage or lookup", async () => {
    const fixture = setup("transfer", { from: "456", amount: "all" });
    isAdminOrPrivileged.mockReturnValue(true);
    await fixture.admin();
    expect(fixture.content()).toContain("two different accounts");
    expect(store.transferPoints).not.toHaveBeenCalled();
    expect(fixture.interaction.guild.members.fetch).not.toHaveBeenCalled();
  });

  it("surfaces store validation without reporting a successful removal", async () => {
    const fixture = setup("remove");
    isAdminOrPrivileged.mockReturnValue(true);
    store.adjustPoints.mockRejectedValue(new store.PointsError("This wallet has insufficient points."));
    await fixture.admin();
    expect(fixture.content()).toContain("This wallet has insufficient points.");
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("handles storage failures without exposing database details in the public response", async () => {
    const fixture = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    store.adjustPoints.mockRejectedValue(new Error("database credentials or internals"));
    await fixture.admin();
    expect(fixture.content()).toContain("Check the balance and history before retrying");
    expect(fixture.content()).not.toContain("database credentials");
    expect(logger.error).toHaveBeenCalledOnce();
  });
});

describe("public staff currency history", () => {
  it("shows adjustments for a former account without requiring membership", async () => {
    const fixture = setup("history");
    isAdminOrPrivileged.mockReturnValue(true);
    store.listPointAdjustments.mockResolvedValue([
      { action: "set_debit", actor_id: "999", amount: 20, reason: "Balance correction", created_at: new Date("2026-12-02T12:00:00Z") },
      { action: "transfer_out", actor_id: "999", counterparty_id: "456", amount: 10, reason: "Hacked account recovery", created_at: new Date("2026-12-01T12:00:00Z") },
    ]);
    await fixture.admin();
    expect(fixture.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({});
    expect(store.listPointAdjustments).toHaveBeenCalledExactlyOnceWith("g1", "123", 10);
    expect(fixture.interaction.guild.members.fetch).not.toHaveBeenCalled();
    expect(fixture.content()).toContain("−20 balance set by <@999>");
    expect(fixture.content()).toContain("−10 transfer out by <@999>; to <@456>");
    expect(fixture.payload().allowedMentions.parse).toEqual([]);
  });

  it("escapes formatting and bounds history cards", async () => {
    const fixture = setup("history");
    isAdminOrPrivileged.mockReturnValue(true);
    store.listPointAdjustments.mockResolvedValue(Array.from({ length: 10 }, () => ({
      action: "transfer_in", actor_id: "9".repeat(32), counterparty_id: "8".repeat(32), amount: Number.MAX_SAFE_INTEGER,
      reason: "**@everyone**\n".repeat(35), created_at: new Date("2026-12-02T12:00:00Z"),
    })));
    await fixture.admin();
    expect(fixture.embed().description.length).toBeLessThan(2000);
    expect(fixture.content()).toContain("\\*\\*");
    expect(fixture.content()).not.toContain("\n**@everyone**");
  });

  it.each([
    ["an emoji at the clipping boundary", "a".repeat(117) + "😀" + "z".repeat(20)],
    ["an emoji-heavy reason", "😀".repeat(100)],
  ])("keeps %s well formed and within the history row budget", async (_label, reason) => {
    const fixture = setup("history");
    isAdminOrPrivileged.mockReturnValue(true);
    store.listPointAdjustments.mockResolvedValue([
      { action: "credit", actor_id: "123456789012345678", amount: 1, reason, created_at: new Date("2026-12-08T00:00:00Z") },
    ]);

    await fixture.admin();

    const renderedReason = fixture.embed().description.split("\n").at(-1);
    expect(renderedReason.isWellFormed()).toBe(true);
    expect(renderedReason.endsWith("…")).toBe(true);
    expect(renderedReason.length).toBeLessThanOrEqual(119);
    expect(fixture.embed().description.length).toBeLessThan(2000);
    expect(fixture.payload().allowedMentions.parse).toEqual([]);
    expect(fixture.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({});
  });

  it("removes a Markdown escape cut off at the end of a history reason", async () => {
    const fixture = setup("history");
    isAdminOrPrivileged.mockReturnValue(true);
    store.listPointAdjustments.mockResolvedValue([
      { action: "credit", actor_id: "123456789012345678", amount: 1,
        reason: "a".repeat(117) + "*" + "z".repeat(20), created_at: new Date("2026-12-08T00:00:00Z") },
    ]);

    await fixture.admin();

    expect(fixture.embed().description.split("\n").at(-1)).toBe("a".repeat(117) + "…");
  });

  it("reports empty staff history clearly", async () => {
    const fixture = setup("history");
    isAdminOrPrivileged.mockReturnValue(true);
    await fixture.admin();
    expect(fixture.content()).toContain("No staff adjustments yet");
  });
});
