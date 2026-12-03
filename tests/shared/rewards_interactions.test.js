import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageFlags } from "discord.js";

vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: vi.fn(() => false) }));

import { isAdminOrPrivileged } from "../../auth.js";
import { COMMAND_CHANNEL_POLICY_BY_GUILD, SLASH_EXPOSURE_BY_GUILD } from "../../configs/command_exposure.js";
import { assertRewardsAccess, assertShopMemberAccess, privateReply, RewardsAccessError } from "../../shared/rewards_interactions.js";

const guildId = "rewards_fixture_guild";
const originalAllowedChannels = process.env.ALLOWED_CHANNEL_IDS;

function interaction(overrides = {}) {
  return {
    guildId, channelId: "test-channel", user: { id: "test-user" },
    replied: false, deferred: false,
    reply: vi.fn(), editReply: vi.fn(), followUp: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  isAdminOrPrivileged.mockReturnValue(false);
  delete process.env.ALLOWED_CHANNEL_IDS;
});

afterEach(() => {
  delete COMMAND_CHANNEL_POLICY_BY_GUILD[guildId];
  delete SLASH_EXPOSURE_BY_GUILD[guildId];
  if (originalAllowedChannels === undefined) delete process.env.ALLOWED_CHANNEL_IDS;
  else process.env.ALLOWED_CHANNEL_IDS = originalAllowedChannels;
});

describe("rewards interaction access", () => {
  it("requires a server for shop and wallet interactions", () => {
    expect(() => assertRewardsAccess(interaction({ guildId: null }), "shop", "shop.main")).toThrow(RewardsAccessError);
    expect(() => assertRewardsAccess(interaction({ guildId: null }), "balance", "points.main")).toThrow("in a server");
  });

  it("rechecks slash exposure when an already-open panel is used", () => {
    const ctx = interaction();
    expect(() => assertRewardsAccess(ctx, "shop", "shop.main")).not.toThrow();
    SLASH_EXPOSURE_BY_GUILD[guildId] = { shop: "off" };
    expect(() => assertRewardsAccess(ctx, "shop", "shop.main")).toThrow("not available in this server");
    expect(() => assertRewardsAccess(ctx, "inventory", "shop.main")).not.toThrow();
    SLASH_EXPOSURE_BY_GUILD[guildId].shop = "on";
    expect(() => assertRewardsAccess(ctx, "shop", "shop.main")).not.toThrow();
  });

  it("enforces the command's per-channel allow and deny policies", () => {
    COMMAND_CHANNEL_POLICY_BY_GUILD[guildId] = {
      "shop.main": { allow: ["test-channel", "denied-channel"], deny: ["denied-channel"] },
    };
    expect(() => assertRewardsAccess(interaction(), "shop", "shop.main")).not.toThrow();
    expect(() => assertRewardsAccess(interaction({ channelId: "other-channel" }), "shop", "shop.main")).toThrow("not available in this channel");
    expect(() => assertRewardsAccess(interaction({ channelId: "denied-channel" }), "shop", "shop.main")).toThrow("not available in this channel");
    expect(() => assertRewardsAccess(interaction({ channelId: "other-channel" }), "balance", "points.main")).not.toThrow();
  });

  it("honours a configured admin bypass but does not assume it for all staff", () => {
    COMMAND_CHANNEL_POLICY_BY_GUILD[guildId] = { "shop.main": { allow: ["another-channel"], allowAdminBypass: true } };
    const ctx = interaction();
    expect(() => assertRewardsAccess(ctx, "shop", "shop.main")).toThrow();
    isAdminOrPrivileged.mockReturnValue(true);
    expect(() => assertRewardsAccess(ctx, "shop", "shop.main")).not.toThrow();
    expect(isAdminOrPrivileged).toHaveBeenCalledWith(ctx);
    COMMAND_CHANNEL_POLICY_BY_GUILD[guildId]["shop.main"].allowAdminBypass = false;
    expect(() => assertRewardsAccess(ctx, "shop", "shop.main")).toThrow();
  });

  it("applies the global allowed-channel list to slash commands and components", () => {
    process.env.ALLOWED_CHANNEL_IDS = " enabled-channel , test-channel , ";
    expect(() => assertRewardsAccess(interaction(), "refund", "shop.main")).not.toThrow();
    expect(() => assertRewardsAccess(interaction({ channelId: "disabled-channel" }), "refund", "shop.main")).toThrow("bot-enabled channel");
    COMMAND_CHANNEL_POLICY_BY_GUILD[guildId] = { "shop.main": { allowAdminBypass: true } };
    isAdminOrPrivileged.mockReturnValue(true);
    expect(() => assertRewardsAccess(interaction({ channelId: "disabled-channel" }), "refund", "shop.main")).toThrow("bot-enabled channel");
  });

  it("treats empty channel allowlists as unrestricted", () => {
    process.env.ALLOWED_CHANNEL_IDS = " , ";
    COMMAND_CHANNEL_POLICY_BY_GUILD[guildId] = { "shop.main": { allow: [] } };
    expect(() => assertRewardsAccess(interaction(), "shop", "shop.main")).not.toThrow();
  });
});

describe("shop member channel restrictions", () => {
  const commands = ["shop", "inventory", "refund", "balance"];

  function restrictShop({ allowAdminBypass = true } = {}) {
    COMMAND_CHANNEL_POLICY_BY_GUILD[guildId] = {
      "shop.main": { allow: ["shop-channel"], allowAdminBypass },
      "points.main": { allow: ["shop-channel"], allowAdminBypass },
    };
  }

  it.each(commands)("restricts ordinary /%s calls to their configured channel", command => {
    restrictShop();
    expect(() => assertShopMemberAccess(interaction({ channelId: "shop-channel" }), command)).not.toThrow();
    expect(() => assertShopMemberAccess(interaction({ channelId: "other-channel" }), command)).toThrow("not available in this channel");
  });

  it.each(commands)("lets configured staff use /%s outside both channel allowlists", command => {
    restrictShop();
    process.env.ALLOWED_CHANNEL_IDS = "shop-channel";
    const ctx = interaction({ channelId: "other-channel" });
    expect(() => assertShopMemberAccess(ctx, command)).toThrow("bot-enabled channel");
    isAdminOrPrivileged.mockReturnValue(true);
    expect(() => assertShopMemberAccess(ctx, command)).not.toThrow();
    expect(isAdminOrPrivileged).toHaveBeenCalledWith(ctx);
  });

  it.each(commands)("never bypasses server requirements or disabled /%s exposure", command => {
    restrictShop();
    isAdminOrPrivileged.mockReturnValue(true);
    expect(() => assertShopMemberAccess(interaction({ guildId: null }), command)).toThrow("in a server");
    SLASH_EXPOSURE_BY_GUILD[guildId] = { [command]: "off" };
    expect(() => assertShopMemberAccess(interaction(), command)).toThrow("not available in this server");
  });

  it("requires the configured bypass flag even for staff", () => {
    restrictShop({ allowAdminBypass: false });
    isAdminOrPrivileged.mockReturnValue(true);
    expect(() => assertShopMemberAccess(interaction(), "shop")).toThrow("not available in this channel");
    process.env.ALLOWED_CHANNEL_IDS = "shop-channel";
    expect(() => assertShopMemberAccess(interaction(), "shop")).toThrow("bot-enabled channel");
  });

  it("rechecks changed channel policies for already-open controls", () => {
    restrictShop();
    const ctx = interaction({ channelId: "shop-channel" });
    expect(() => assertShopMemberAccess(ctx, "inventory")).not.toThrow();
    COMMAND_CHANNEL_POLICY_BY_GUILD[guildId]["shop.main"].allow = ["new-shop-channel"];
    expect(() => assertShopMemberAccess(ctx, "inventory")).toThrow("not available in this channel");
  });

  it("preserves existing global access rules when the guild has no shop policy", () => {
    for (const command of commands) expect(() => assertShopMemberAccess(interaction(), command)).not.toThrow();
    process.env.ALLOWED_CHANNEL_IDS = "another-channel";
    isAdminOrPrivileged.mockReturnValue(true);
    for (const command of commands) expect(() => assertShopMemberAccess(interaction(), command)).toThrow("bot-enabled channel");
  });

  it("does not change currency or other callers of the original access helper", () => {
    restrictShop();
    COMMAND_CHANNEL_POLICY_BY_GUILD[guildId]["points.admin"] = { allow: ["shop-channel"], allowAdminBypass: true };
    COMMAND_CHANNEL_POLICY_BY_GUILD[guildId]["another.command"] = { allow: ["shop-channel"], allowAdminBypass: true };
    isAdminOrPrivileged.mockReturnValue(true);
    const ctx = interaction({ channelId: "other-channel" });
    expect(() => assertRewardsAccess(ctx, "currency", "points.admin")).not.toThrow();
    expect(() => assertRewardsAccess(ctx, "another", "another.command")).not.toThrow();
    process.env.ALLOWED_CHANNEL_IDS = "shop-channel";
    expect(() => assertRewardsAccess(ctx, "currency", "points.admin")).toThrow("bot-enabled channel");
    expect(() => assertRewardsAccess(ctx, "another", "another.command")).toThrow("bot-enabled channel");
    expect(() => assertRewardsAccess(ctx, "shop", "shop.main")).toThrow("bot-enabled channel");
    expect(() => assertShopMemberAccess(ctx, "shop")).not.toThrow();
  });

  it.each(["currency", "shopadmin", "m8ball", "constructor", "__proto__"])("rejects opting unrelated /%s into shop-only bypass", command => {
    restrictShop();
    isAdminOrPrivileged.mockReturnValue(true);
    expect(() => assertShopMemberAccess(interaction(), command)).toThrow("Unknown shop member command");
  });
});

describe("private rewards replies", () => {
  it("makes an initial reply ephemeral and disables all mentions", async () => {
    const ctx = interaction();
    await privateReply(ctx, "Your wallet is private.");
    expect(ctx.reply).toHaveBeenCalledExactlyOnceWith({
      content: "Your wallet is private.", flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [], repliedUser: false },
    });
    expect(ctx.editReply).not.toHaveBeenCalled();
    expect(ctx.followUp).not.toHaveBeenCalled();
  });

  it("retains Components V2 flags while forcing a new response private", async () => {
    const ctx = interaction();
    const components = [{ type: 10, content: "Private details" }];
    await privateReply(ctx, { components, flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: ["everyone"] } });
    expect(ctx.reply).toHaveBeenCalledExactlyOnceWith({
      components, flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
      allowedMentions: { parse: [], repliedUser: false },
    });
  });

  it("edits an acknowledged private reply without trying to change its ephemeral state", async () => {
    const ctx = interaction({ deferred: true });
    const embeds = [{ title: "Your balance" }];
    await privateReply(ctx, { embeds });
    expect(ctx.editReply).toHaveBeenCalledExactlyOnceWith({ embeds, allowedMentions: { parse: [], repliedUser: false } });
    expect(ctx.reply).not.toHaveBeenCalled();
    expect(ctx.followUp).not.toHaveBeenCalled();
  });

  it("keeps Components V2 on an edit while omitting the immutable ephemeral flag", async () => {
    const ctx = interaction({ deferred: true });
    const components = [{ type: 10, content: "Private inventory" }];
    await privateReply(ctx, { components, flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral });
    expect(ctx.editReply).toHaveBeenCalledExactlyOnceWith({
      components, flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [], repliedUser: false },
    });
  });

  it("explicitly makes follow-ups private even after a public initial response", async () => {
    const ctx = interaction({ replied: true, deferred: true });
    const components = [{ type: 10, content: "Private result" }];
    await privateReply(ctx, { components, flags: MessageFlags.IsComponentsV2 });
    expect(ctx.followUp).toHaveBeenCalledExactlyOnceWith({
      components, flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
      allowedMentions: { parse: [], repliedUser: false },
    });
    expect(ctx.editReply).not.toHaveBeenCalled();
    expect(ctx.reply).not.toHaveBeenCalled();
  });
});
