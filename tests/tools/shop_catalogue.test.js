import { describe, expect, it } from "vitest";
import { SHOP_PRESETS, listingFromPreset } from "../../tools/shop_catalogue.js";
import { ShopError } from "../../tools/shop_store.js";

describe("approved cosmetic starter catalogue", () => {
  it("contains the approved basic, premium, and gradient choices at their agreed prices", () => {
    expect(SHOP_PRESETS.filter(item => item.category === "basic").map(item => [item.id, item.price])).toEqual([
      ["lightning", 10], ["sparkle", 10], ["pokeball", 10], ["team-tppc", 10],
      ["team-aqua", 10], ["team-magma", 10], ["team-plasma", 10], ["team-galactic", 10],
    ]);
    expect(SHOP_PRESETS.filter(item => item.category === "premium").map(item => [item.id, item.price])).toEqual([
      ["crown", 25], ["pokemon-art", 25],
    ]);
    expect(SHOP_PRESETS.filter(item => item.category === "gradient").map(item => [item.id, item.price])).toEqual([
      ["sunset", 50], ["aurora", 50], ["royal-purple", 50],
    ]);
    expect(new Set(SHOP_PRESETS.map(item => item.id)).size).toBe(SHOP_PRESETS.length);
  });

  it("binds a dedicated role to a permanent non-refundable listing using existing points", () => {
    expect(listingFromPreset("lightning", "<@&123>")).toEqual({
      id: "lightning", roleId: "123", price: 10, currency: "loot", refundPercent: 0, name: "Lightning icon",
    });
    for (const currency of ["loot", "trivia", "scramble"]) {
      expect(listingFromPreset("sunset", "456", currency)).toMatchObject({ price: 50, currency, refundPercent: 0 });
    }
  });

  it("rejects unknown choices, unrelated currency identifiers, and invalid role input", () => {
    for (const preset of ["staff", "booster", "constructor", "SUNSET", undefined]) {
      expect(() => listingFromPreset(preset, "123")).toThrow(ShopError);
    }
    for (const currency of ["points", "__proto__", "toString", "", null]) {
      expect(() => listingFromPreset("crown", "123", currency)).toThrow(ShopError);
    }
    for (const role of ["@Staff", "<@123>", "<@&123> extra", "", null]) {
      expect(() => listingFromPreset("crown", role)).toThrow(ShopError);
    }
  });

  it("keeps catalogue prices unchanged when callers edit a generated listing", () => {
    const listing = listingFromPreset("crown", "123");
    listing.price = 1;
    expect(listingFromPreset("crown", "123").price).toBe(25);
    expect(Object.isFrozen(SHOP_PRESETS)).toBe(true);
    expect(SHOP_PRESETS.every(Object.isFrozen)).toBe(true);
  });
});
