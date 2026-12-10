import { MessageFlags, SlashCommandBuilder } from "discord.js";
import { isAdminOrPrivileged } from "../auth.js";
import { logger } from "../shared/logger.js";
import { assertRewardsAccess, privateReply, RewardsAccessError } from "../shared/rewards_interactions.js";
import { SHOP_PRESETS } from "./shop_catalogue.js";
import { SHOP_ITEM_CATEGORIES } from "./shop_categories.js";
import { MAX_INVENTORY_QUANTITY, ShopError } from "./shop_store.js";

const itemIdOption = option => option.setName("item_id").setDescription("Shop item ID, such as zing-zap")
  .setMinLength(1).setMaxLength(32).setRequired(true);
const roleOption = option => option.setName("role").setDescription("Discord role awarded for this listing").setRequired(true);
const pageOption = option => option.setName("page").setDescription("Page number, starting at 1").setMinValue(1);

function listingTerms(sub) {
  return sub.addIntegerOption(option => option.setName("price").setDescription("Purchase price in points")
    .setMinValue(1).setMaxValue(1_000_000).setRequired(true))
    .addIntegerOption(option => option.setName("refund_percent").setDescription("Percentage of the purchase price refunded")
      .setMinValue(0).setMaxValue(100).setRequired(true))
    .addStringOption(option => option.setName("name").setDescription("Display name shown in the shop")
      .setMinLength(1).setMaxLength(80).setRequired(true));
}

function definition() {
  return new SlashCommandBuilder()
    .setName("shopadmin").setDescription("Manage shop listings and redeem inventory items").setDMPermission(false)
    .addSubcommand(sub => sub.setName("list").setDescription("View enabled and paused listings").addIntegerOption(pageOption))
    .addSubcommand(sub => listingTerms(sub.setName("set").setDescription("Create or update a cosmetic role listing")
      .addStringOption(itemIdOption).addRoleOption(roleOption)))
    .addSubcommand(sub => listingTerms(sub.setName("item").setDescription("Create or update an inventory item members can buy by the copy")
      .addStringOption(itemIdOption)))
    .addSubcommand(sub => sub.setName("redeem").setDescription("Use copies of an inventory item held by a member")
      .addStringOption(itemIdOption)
      .addUserOption(option => option.setName("user").setDescription("Member whose items to redeem").setRequired(true))
      .addIntegerOption(option => option.setName("quantity").setDescription("Number of copies to use")
        .setMinValue(1).setMaxValue(MAX_INVENTORY_QUANTITY).setRequired(true)))
    .addSubcommand(sub => sub.setName("category").setDescription("Change a listing’s shop category")
      .addStringOption(itemIdOption)
      .addStringOption(option => option.setName("category").setDescription("Category shown in the shop").setRequired(true)
        .addChoices(...SHOP_ITEM_CATEGORIES.map(({ id, label }) => ({ name: label, value: id })))))
    .addSubcommand(sub => sub.setName("pause").setDescription("Hide a listing and stop new purchases").addStringOption(itemIdOption))
    .addSubcommand(sub => sub.setName("resume").setDescription("Put a paused listing back on sale").addStringOption(itemIdOption))
    .addSubcommand(sub => sub.setName("delete").setDescription("Delete a listing and preserve purchased roles and receipts").addStringOption(itemIdOption))
    .addSubcommand(sub => sub.setName("check").setDescription("Check listing details or inspect a cosmetic role").addStringOption(itemIdOption))
    .addSubcommand(sub => sub.setName("presets").setDescription("Browse the starter catalogue").addIntegerOption(pageOption))
    .addSubcommand(sub => sub.setName("preset").setDescription("Bind a starter preset to a Discord role")
      .addStringOption(option => option.setName("preset").setDescription("Starter item to list").setRequired(true)
        .addChoices(...SHOP_PRESETS.map(({ id, name }) => ({ name, value: id }))))
      .addRoleOption(roleOption))
    .addSubcommand(sub => sub.setName("help").setDescription("Show shop administration commands"))
    .toJSON();
}

function readOptions(options) {
  const sub = options.getSubcommand();
  switch (sub) {
    case "set":
    case "item":
      return { sub, args: [], listing: {
        id: options.getString("item_id", true),
        roleId: sub === "item" ? null : options.getRole("role", true).id,
        price: options.getInteger("price", true),
        refundPercent: options.getInteger("refund_percent", true),
        name: options.getString("name", true),
      } };
    case "redeem":
      return { sub, args: [options.getString("item_id", true), options.getUser("user", true).id, options.getInteger("quantity", true)] };
    case "preset":
      return { sub, args: [options.getString("preset", true), options.getRole("role", true).id] };
    case "category":
      return { sub, args: [options.getString("item_id", true), options.getString("category", true)] };
    case "pause":
    case "resume":
    case "delete":
    case "check":
      return { sub, args: [options.getString("item_id", true)] };
    case "list":
    case "presets": {
      const page = options.getInteger("page");
      return { sub, args: page == null ? [] : [page] };
    }
    case "help":
      return { sub, args: [] };
    default:
      throw new ShopError("Choose a shop administration command.");
  }
}

export function registerShopAdminSlash(register, runAdmin) {
  register.slash(definition(), async ({ interaction }) => {
    try {
      assertRewardsAccess(interaction, "shopadmin", "shop.admin");
      if (!isAdminOrPrivileged(interaction)) throw new ShopError("You do not have permission to manage the shop.");
    } catch (err) {
      if (!(err instanceof ShopError || err instanceof RewardsAccessError)) throw err;
      return privateReply(interaction, err.message);
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    let response;
    try {
      response = await runAdmin({
        guildId: interaction.guildId, guild: interaction.guild, author: interaction.user,
        cmd: "/shopadmin", requestId: interaction.id, ...readOptions(interaction.options),
      });
    } catch (err) {
      if (err instanceof ShopError) response = err.message;
      else {
        logger.error("shop.admin.failed", { guildId: interaction.guildId, error: logger.serializeError(err) });
        response = "The shop is unavailable right now. Check your listing before retrying.";
      }
    }
    return privateReply(interaction, response);
  }, { category: "Tools", admin: true });
}
