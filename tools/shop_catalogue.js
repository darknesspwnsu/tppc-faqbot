import { POINT_TABLES, ShopError } from "./shop_store.js";

// Presets describe the approved starting selection. Staff bind each one to a
// dedicated Discord cosmetic role; no role is created or listed automatically.
export const SHOP_PRESETS = Object.freeze([
  { id: "lightning", name: "Lightning icon", category: "basic", price: 10 },
  { id: "sparkle", name: "Sparkle icon", category: "basic", price: 10 },
  { id: "pokeball", name: "Poké Ball icon", category: "basic", price: 10 },
  { id: "team-tppc", name: "Team TPPC icon", category: "basic", price: 10 },
  { id: "team-aqua", name: "Team Aqua icon", category: "basic", price: 10 },
  { id: "team-magma", name: "Team Magma icon", category: "basic", price: 10 },
  { id: "team-plasma", name: "Team Plasma icon", category: "basic", price: 10 },
  { id: "team-galactic", name: "Team Galactic icon", category: "basic", price: 10 },
  { id: "crown", name: "Crown icon", category: "premium", price: 25 },
  { id: "pokemon-art", name: "Custom Pokémon artwork", category: "premium", price: 25 },
  { id: "sunset", name: "Sunset gradient", category: "gradient", price: 50 },
  { id: "aurora", name: "Aurora gradient", category: "gradient", price: 50 },
  { id: "royal-purple", name: "Royal Purple gradient", category: "gradient", price: 50 },
].map(Object.freeze));

export function listingFromPreset(presetId, roleId, currency = "loot") {
  const preset = SHOP_PRESETS.find(item => item.id === presetId);
  if (!preset) throw new ShopError("Unknown cosmetic preset. Use shopadmin presets to see the starter catalogue.");
  if (!Object.hasOwn(POINT_TABLES, currency)) throw new ShopError("Choose loot, trivia, or scramble points.");
  const role = /^(?:<@&(\d+)>|(\d+))$/.exec(String(roleId || ""));
  if (!role) throw new ShopError("Choose an existing cosmetic role using its mention or numeric role ID.");
  return {
    id: preset.id,
    roleId: role[1] || role[2],
    price: preset.price,
    currency,
    refundPercent: 0,
    name: preset.name,
  };
}
