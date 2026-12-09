export const SHOP_ITEM_CATEGORIES = Object.freeze([
  { id: "basic", label: "Basic icons", emoji: "✨" },
  { id: "premium", label: "Premium icons", emoji: "👑" },
  { id: "gradient", label: "Name colours", emoji: "🎨" },
  { id: "other", label: "Other cosmetics", emoji: "✦" },
].map(Object.freeze));

export function isShopItemCategory(value) {
  return SHOP_ITEM_CATEGORIES.some(category => category.id === value);
}

export function shopCategoryLabel(value) {
  return SHOP_ITEM_CATEGORIES.find(category => category.id === value)?.label || "Other cosmetics";
}
