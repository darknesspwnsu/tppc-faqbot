import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApplicationCommandOptionType as Type, MessageFlags } from "discord.js";
import { isAdminOrPrivileged } from "../../auth.js";
import { SLASH_EXPOSURE_BY_GUILD } from "../../configs/command_exposure.js";
import { registerShopAdminSlash } from "../../tools/shop_admin_slash.js";
import { SHOP_PRESETS } from "../../tools/shop_catalogue.js";
import { SHOP_ITEM_CATEGORIES } from "../../tools/shop_categories.js";
import { ShopError } from "../../tools/shop_store.js";

vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: vi.fn() }));

const guildId = "shop_admin_slash_test";
const allowedMentions = { parse: [], repliedUser: false };

function setup(sub, values = {}) {
  const runAdmin = vi.fn().mockResolvedValue("Saved.");
  const slash = vi.fn();
  registerShopAdminSlash({ slash }, runAdmin);
  const [def, handler, meta] = slash.mock.calls[0];
  const interaction = {
    id: "interaction1", guild: { id: guildId }, guildId, channelId: "c1", user: { id: "u1" },
    reply: vi.fn(), editReply: vi.fn(),
    deferReply: vi.fn(async () => { interaction.deferred = true; }),
    options: {
      getSubcommand: vi.fn(() => sub),
      getString: key => values[key], getInteger: key => values[key] ?? null, getRole: key => values[key], getUser: key => values[key],
    },
  };
  return { def, meta, interaction, runAdmin, run: () => handler({ interaction }) };
}

beforeEach(() => {
  vi.stubEnv("ALLOWED_CHANNEL_IDS", "");
  isAdminOrPrivileged.mockReset().mockReturnValue(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  delete SLASH_EXPOSURE_BY_GUILD[guildId];
});

describe("/shopadmin", () => {
  it("offers named staff options with Discord bounds, role pickers and choices", () => {
    const { def, meta } = setup();
    expect(def).toMatchObject({ name: "shopadmin", dm_permission: false });
    expect(meta.admin).toBe(true);
    expect(def.default_member_permissions).toBeUndefined();
    const subs = Object.fromEntries(def.options.map(sub => [sub.name, sub.options]));
    expect(Object.keys(subs).sort()).toEqual(["category", "check", "delete", "help", "item", "list", "pause", "preset", "presets", "redeem", "resume", "set"]);
    expect(subs.set).toMatchObject([
      { name: "item_id", type: Type.String, min_length: 1, max_length: 32, required: true },
      { name: "role", type: Type.Role, required: true },
      { name: "price", type: Type.Integer, min_value: 1, max_value: 1_000_000, required: true },
      { name: "refund_percent", type: Type.Integer, min_value: 0, max_value: 100, required: true },
      { name: "name", type: Type.String, min_length: 1, max_length: 80, required: true },
    ]);
    expect(subs.category[1].choices).toEqual(SHOP_ITEM_CATEGORIES.map(({ id, label }) => ({ name: label, value: id })));
    expect(subs.item).toEqual(subs.set.filter(option => option.name !== "role"));
    expect(subs.redeem).toMatchObject([
      { name: "item_id", type: Type.String, required: true },
      { name: "user", type: Type.User, required: true },
      { name: "quantity", type: Type.Integer, min_value: 1, max_value: 4_294_967_295, required: true },
    ]);
    expect(subs.preset[0].choices).toEqual(SHOP_PRESETS.map(({ id, name }) => ({ name, value: id })));
    for (const sub of ["list", "presets"]) expect(subs[sub][0]).toMatchObject({ name: "page", type: Type.Integer, min_value: 1, required: false });
  });

  it("rejects a regular member before reading any options or running the action", async () => {
    isAdminOrPrivileged.mockReturnValue(false);
    const { run, interaction, runAdmin } = setup("delete", { item_id: "swift" });
    await run();
    expect(isAdminOrPrivileged).toHaveBeenCalledWith(interaction);
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "You do not have permission to manage the shop.", flags: MessageFlags.Ephemeral, allowedMentions,
    });
    expect(interaction.options.getSubcommand).not.toHaveBeenCalled();
    expect(runAdmin).not.toHaveBeenCalled();
  });

  it.each(["dm", "disabled", "channel"])("respects %s restrictions before accessing staff data", async gate => {
    const { run, interaction, runAdmin } = setup("list");
    if (gate === "dm") interaction.guildId = null;
    if (gate === "disabled") SLASH_EXPOSURE_BY_GUILD[guildId] = { shopadmin: "off" };
    if (gate === "channel") vi.stubEnv("ALLOWED_CHANNEL_IDS", "different-channel");
    await run();
    expect(interaction.reply.mock.lastCall[0].flags).toBe(MessageFlags.Ephemeral);
    expect(runAdmin).not.toHaveBeenCalled();
  });

  it("passes named listing values independently and acknowledges privately before saving", async () => {
    const { run, interaction, runAdmin } = setup("set", {
      item_id: "blue", role: { id: "123" }, price: 10, refund_percent: 0, name: "Team Aqua  🌊",
    });
    await run();
    expect(runAdmin).toHaveBeenCalledExactlyOnceWith({
      guildId, guild: interaction.guild, author: interaction.user, cmd: "/shopadmin", sub: "set", args: [], requestId: "interaction1",
      listing: { id: "blue", roleId: "123", price: 10, refundPercent: 0, name: "Team Aqua  🌊" },
    });
    expect(interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.deferReply.mock.invocationCallOrder[0]).toBeLessThan(runAdmin.mock.invocationCallOrder[0]);
    expect(interaction.editReply).toHaveBeenCalledWith({ content: "Saved.", allowedMentions });
  });

  it.each([
    ["preset", { preset: "sunset", role: { id: "123" } }, ["sunset", "123"]],
    ["category", { item_id: "swift", category: "basic" }, ["swift", "basic"]],
    ["check", { item_id: "swift" }, ["swift"]],
    ["redeem", { item_id: "ticket", user: { id: "501" }, quantity: 2 }, ["ticket", "501", 2]],
    ["pause", { item_id: "swift" }, ["swift"]],
    ["resume", { item_id: "swift" }, ["swift"]],
    ["delete", { item_id: "swift" }, ["swift"]],
    ["list", { page: 2 }, [2]],
    ["presets", {}, []],
    ["help", {}, []],
  ])("routes %s to the shared admin action", async (sub, values, args) => {
    const { run, runAdmin } = setup(sub, values);
    await run();
    expect(runAdmin).toHaveBeenCalledWith(expect.objectContaining({ sub, args, guildId }));
  });

  it("delivers a private components-v2 listing without changing its flags or pinging roles", async () => {
    const { run, interaction, runAdmin } = setup("list");
    const card = { flags: MessageFlags.IsComponentsV2, components: [{ type: 17, components: [{ type: 10, content: "<@&123>" }] }] };
    runAdmin.mockResolvedValue(card);
    await run();
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledWith({ ...card, allowedMentions });
  });

  it("reports staff input errors privately after a defer", async () => {
    const { run, runAdmin, interaction } = setup("list", { page: 99 });
    runAdmin.mockRejectedValue(new ShopError("Choose a page from 1 to 2."));
    await run();
    expect(interaction.editReply).toHaveBeenCalledWith({ content: "Choose a page from 1 to 2.", allowedMentions });
  });
});
