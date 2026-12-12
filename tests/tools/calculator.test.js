import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs/promises";
import { registerCalculator, __testables } from "../../tools/calculator.js";

const {
  parseNum,
  levelToExp,
  expToLevel,
  marketPriceAtLevel,
  buyerPaysAtLevel,
  sellerGetsAtLevel,
  minLevelForTarget,
  maxLevelForBudget,
  levelForBuyerPays,
  levelForSellerGets,
} = __testables;

function makeMessage() {
  return {
    author: { id: "123456789012345678" },
    reply: vi.fn(async () => {}),
  };
}

function replyText(message) {
  return message.reply.mock.calls.map(([payload]) => {
    if (typeof payload === "string") return payload;
    return payload.embeds.map((embed) => [
      embed.title, embed.description,
      ...(embed.fields || []).flatMap((field) => [field.name, field.value]),
      embed.footer?.text,
    ].filter(Boolean).join("\n")).join("\n");
  }).join("\n");
}

function firstEmbed(message) {
  return message.reply.mock.calls[0][0].embeds[0];
}

function makeRegistry() {
  const handlers = new Map(); // command -> fn
  const meta = new Map(); // command -> { aliases, helpTier... }
  const components = new Map();
  const register = (cmd, fn, help, opts = {}) => {
    handlers.set(cmd, fn);
    meta.set(cmd, { help, opts });
  };
  register.component = (prefix, fn) => components.set(prefix, fn);
  return { register, handlers, meta, components };
}

async function runBang(handlers, cmd, rest) {
  const fn = handlers.get(cmd);
  if (!fn) throw new Error(`Missing handler for ${cmd}`);
  const message = makeMessage();
  await fn({ message, rest: rest ?? "" });
  return message;
}

describe("calculator.js", () => {
  let handlers;
  let components;

  beforeEach(() => {
    const reg = makeRegistry();
    registerCalculator(reg.register);
    handlers = reg.handlers;
    components = reg.components;
    __testables.setTrainerTable(null);
  });

  it("registers !calculate and !calculator", () => {
    expect(handlers.has("!calculate")).toBe(true);
    expect(handlers.has("!calculator")).toBe(true);
  });

  it("!calculate with empty args replies", async () => {
    const msg = await runBang(handlers, "!calculate", "");
    expect(msg.reply).toHaveBeenCalledTimes(1);
  });

  it("help replies", async () => {
    const msg = await runBang(handlers, "!calculate", "help");
    expect(msg.reply).toHaveBeenCalledTimes(1);
  });

  it("unknown function replies", async () => {
    const msg = await runBang(handlers, "!calculate", "nope 123");
    expect(msg.reply).toHaveBeenCalledTimes(1);
  });

  it("l2e and l2eb reply for valid input", async () => {
    const msg1 = await runBang(handlers, "!calculate", "l2e 125");
    expect(msg1.reply).toHaveBeenCalledTimes(1);

    const msg2 = await runBang(handlers, "!calculate", "l2eb 125");
    expect(msg2.reply).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["l2e 10", "Level to EXP", "EXP", "**1,001**"],
    ["l2eb 3500", "Level to EXP", "EXP", "**42.88 bil**"],
    ["e2l 1001", "EXP to level", "Level", "**10**"],
    ["eb2l 0.000001001", "EXP to level", "Level", "**10**"],
    ["ld 3 2", "Level difference", "Equivalent level", "**2**"],
    ["la 1 2", "Add levels", "Combined level", "**2**"],
    ["ea 2 9", "Add EXP", "Combined level", "**2**"],
    ["eba 0.000000002 0.000000009", "Add EXP", "Combined level", "**2**"],
  ])("%s exposes its result in a named embed field", async (input, title, fieldName, value) => {
    const msg = await runBang(handlers, "!calculate", input);
    const embed = firstEmbed(msg);
    expect(embed.title).toBe(`🧮 ${title}`);
    expect(embed.fields.find((field) => field.name === fieldName)?.value).toBe(value);
    expect(msg.reply.mock.calls[0][0].allowedMentions).toEqual({ parse: [], repliedUser: false });
  });

  it("buy and sell cards preserve PP comparisons and the EXP pricing caveat", async () => {
    const buy = firstEmbed(await runBang(handlers, "!calculate", "buy 200"));
    expect(buy.description).toContain("$200");
    expect(buy.fields).toEqual([
      { name: "PP: no", value: "Level **2**", inline: true },
      { name: "PP: yes", value: "Level **3**", inline: true },
    ]);
    expect(buy.footer.text).toContain("Prices are based on actual EXP");
    const sell = firstEmbed(await runBang(handlers, "!calculate", "sell 100"));
    expect(sell.description).toContain("independent of PP");
    expect(sell.fields.map((field) => field.value)).toEqual(["Level **2**", "Level **2**"]);
    expect(sell.footer.text).toContain("higher EXP may cost more");
  });

  it("fractional levels keep the calculator's existing whole-level flooring", async () => {
    const converted = firstEmbed(await runBang(handlers, "!calculate", "l2e 125.9"));
    expect(converted.fields).toEqual([
      { name: "Level", value: "125", inline: true },
      { name: "EXP", value: "**1,953,126**", inline: true },
    ]);
    const summed = firstEmbed(await runBang(handlers, "!calculate", "la 1.9 2.9"));
    expect(summed.fields.find((field) => field.name === "Input levels").value).toBe("1, 2");
    expect(summed.fields.find((field) => field.name === "Total EXP").value).toBe("11\n0.00 bil");
  });

  it("help opens a public Manual tab with all function syntax", async () => {
    const msg = await runBang(handlers, "!calculate", "help");
    const embed = firstEmbed(msg);
    expect(embed.title).toBe("🧮 Calculator · Manual");
    expect(embed.fields.map((field) => field.name)).toEqual([
      "Convert levels and EXP", "Add or compare", "Perfect EXP", "Buy or sell",
    ]);
    for (const name of ["l2e", "l2eb", "e2l", "eb2l", "la", "ea", "eba", "ld", "perf", "buy", "buym", "sell", "sellm"]) {
      expect(replyText(msg)).toContain(`\`${name} `);
    }
    const payload = msg.reply.mock.calls[0][0];
    expect(payload).not.toHaveProperty("flags");
    expect(payload.components[0].components).toEqual([
      { type: 2, label: "Manual", style: 1, custom_id: "calc_help:123456789012345678:manual" },
      { type: 2, label: "Examples", style: 2, custom_id: "calc_help:123456789012345678:examples" },
    ]);
  });

  it.each([["!calculate", "help"], ["!calculator", ""], ["!calculator", "help"]])(
    "%s %s opens the same owner-bound public Manual panel", async (cmd, args) => {
      const msg = await runBang(handlers, cmd, args);
      const payload = msg.reply.mock.calls[0][0];
      expect(payload.embeds[0].title).toBe("🧮 Calculator · Manual");
      expect(payload.components[0].components[0].custom_id).toBe("calc_help:123456789012345678:manual");
      expect(payload).not.toHaveProperty("flags");
    }
  );

  it("the panel owner switches tabs in place and can switch back", async () => {
    const click = components.get("calc_help:");
    const interaction = {
      customId: "calc_help:123456789012345678:examples",
      user: { id: "123456789012345678" },
      update: vi.fn(async () => {}),
      reply: vi.fn(async () => {}),
    };
    await click({ interaction });
    expect(interaction.reply).not.toHaveBeenCalled();
    const examples = interaction.update.mock.calls[0][0];
    expect(examples.embeds[0].title).toBe("🧮 Calculator · Examples");
    expect(examples.embeds[0].fields.find((field) => field.name === "Perfect EXP").value)
      .toBe("`!calc perf 100000 120000`");
    expect(examples.components[0].components.map((button) => button.style)).toEqual([2, 1]);
    expect(examples.components[0].components.every((button) => !button.disabled)).toBe(true);
    expect(examples).not.toHaveProperty("flags");
    interaction.customId = examples.components[0].components[0].custom_id;
    await click({ interaction });
    expect(interaction.update.mock.calls[1][0].embeds[0].title).toBe("🧮 Calculator · Manual");
  });

  it.each(["manual", "examples"])("another member gets their own public %s panel", async (tab) => {
    const original = (await runBang(handlers, "!calculate", "help")).reply.mock.calls[0][0];
    const before = JSON.stringify(original);
    const interaction = {
      customId: `calc_help:123456789012345678:${tab}`,
      user: { id: "987654321098765432" },
      message: original,
      update: vi.fn(async () => {}),
      reply: vi.fn(async () => {}),
    };
    await components.get("calc_help:")({ interaction });
    expect(interaction.update).not.toHaveBeenCalled();
    expect(JSON.stringify(original)).toBe(before);
    const panel = interaction.reply.mock.calls[0][0];
    expect(panel.embeds[0].title).toBe(`🧮 Calculator · ${tab === "manual" ? "Manual" : "Examples"}`);
    expect(panel.components[0].components.map((button) => button.custom_id)).toEqual([
      "calc_help:987654321098765432:manual", "calc_help:987654321098765432:examples",
    ]);
    expect(panel.components[0].components.every((button) => !button.disabled)).toBe(true);
    expect(panel).not.toHaveProperty("flags");
    expect(panel.allowedMentions).toEqual({ parse: [], repliedUser: false });
    interaction.customId = panel.components[0].components[0].custom_id;
    await components.get("calc_help:")({ interaction });
    expect(interaction.update).toHaveBeenCalledTimes(1);
  });

  it("buttons remain usable after registering a fresh calculator instance", async () => {
    const old = (await runBang(handlers, "!calculate", "help")).reply.mock.calls[0][0];
    const fresh = makeRegistry();
    registerCalculator(fresh.register);
    const interaction = {
      customId: old.components[0].components[1].custom_id,
      user: { id: "123456789012345678" },
      update: vi.fn(async () => {}),
      reply: vi.fn(async () => {}),
    };
    await fresh.components.get("calc_help:")({ interaction });
    expect(interaction.update.mock.calls[0][0].embeds[0].title).toBe("🧮 Calculator · Examples");
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  it.each([
    "calc_help:123456789012345678:missing", "calc_help::manual",
    "calc_help:someone:examples", "calc_help:123456789012345678:manual:extra",
  ])("malformed tab %s gets a concise public error", async (customId) => {
    const interaction = {
      customId,
      user: { id: "123456789012345678" },
      update: vi.fn(async () => {}),
      reply: vi.fn(async () => {}),
    };
    await components.get("calc_help:")({ interaction });
    expect(interaction.update).not.toHaveBeenCalled();
    const payload = interaction.reply.mock.calls[0][0];
    expect(payload.content).toContain("tab is unavailable");
    expect(payload).not.toHaveProperty("flags");
  });

  it("long input lists retain every value within Discord field limits", async () => {
    const inputs = Array.from({ length: 550 }, (_, i) => i + 1);
    const msg = await runBang(handlers, "!calculate", `la ${inputs.join(" ")}`);
    const embeds = msg.reply.mock.calls.flatMap(([payload]) => payload.embeds);
    const inputFields = embeds.flatMap((embed) => embed.fields || [])
      .filter((field) => field.name.startsWith("Input levels"));
    expect(inputFields.length).toBeGreaterThan(1);
    expect(inputFields.map((field) => field.value).join("")).toBe(inputs.join(", "));
    for (const embed of embeds) {
      expect(embed.fields.length).toBeLessThanOrEqual(25);
      for (const field of embed.fields) expect(field.value.length).toBeLessThanOrEqual(1024);
    }
  });

  it("l2e rejects negative or missing args silently", async () => {
    const msg1 = await runBang(handlers, "!calculate", "l2e");
    expect(msg1.reply).toHaveBeenCalledTimes(0);

    const msg2 = await runBang(handlers, "!calculate", "l2e -5");
    expect(msg2.reply).toHaveBeenCalledTimes(0);
  });

  it("e2l parses formatted numbers and replies", async () => {
    const msg = await runBang(handlers, "!calculate", "e2l 100,162");
    expect(msg.reply).toHaveBeenCalledTimes(1);

    const msg2 = await runBang(handlers, "!calculate", "e2l  100_162 ");
    expect(msg2.reply).toHaveBeenCalledTimes(1);
  });

  it("eb2l accepts decimals in billions", async () => {
    const msg = await runBang(handlers, "!calculate", "eb2l 42.5");
    expect(msg.reply).toHaveBeenCalledTimes(1);
  });

  it("buy / buym reply for valid input", async () => {
    const msg = await runBang(handlers, "!calculate", "buy 500000000");
    expect(msg.reply).toHaveBeenCalledTimes(1);

    const msg2 = await runBang(handlers, "!calculate", "buym 500");
    expect(msg2.reply).toHaveBeenCalledTimes(1);
  });

  it("sell / sellm reply for valid input", async () => {
    const msg = await runBang(handlers, "!calculate", "sell 250000000");
    expect(msg.reply).toHaveBeenCalledTimes(1);

    const msg2 = await runBang(handlers, "!calculate", "sellm 250");
    expect(msg2.reply).toHaveBeenCalledTimes(1);
  });

  it("ld replies for valid input", async () => {
    const msg = await runBang(handlers, "!calculate", "ld 1500 1200");
    expect(msg.reply).toHaveBeenCalledTimes(1);
  });

  it("la replies for valid input", async () => {
    const msg = await runBang(handlers, "!calculate", "la 100 200 300");
    expect(msg.reply).toHaveBeenCalledTimes(1);
  });

  it("ea and eba reply for valid input", async () => {
    const msg = await runBang(handlers, "!calculate", "ea 100000 200000 300000");
    expect(msg.reply).toHaveBeenCalledTimes(1);

    const msg2 = await runBang(handlers, "!calculate", "eba 42.5 10 1.25");
    expect(msg2.reply).toHaveBeenCalledTimes(1);
  });

  it("perf returns a trainer plan", async () => {
    __testables.setTrainerTable({
      data: [
        { name: "TrainerA", number: 1, expDay: 10, expNight: 10 },
        { name: "TrainerB", number: 2, expDay: 1, expNight: 1 },
      ],
    });

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T15:00:00Z"));

    const msg = await runBang(handlers, "!calculate", "perf 1 13");
    const replyArg = replyText(msg);
    expect(firstEmbed(msg).title).toBe("📈 Perfect EXP plan");
    expect(replyArg).toContain("TrainerA");
    expect(replyArg).toContain("TrainerB");
    expect(replyArg).toContain("**1** × 1");
    expect(replyArg).toContain("Before you train");
    expect(replyArg).toContain("Test unfamiliar trainers with a dummy battle");
    expect(replyArg).toContain("Update 5/14/23");

    vi.useRealTimers();
    __testables.setTrainerTable(null);
  });

  it("perf uses daytime exp values", async () => {
    __testables.setTrainerTable({
      data: [{ name: "DayGym", number: 9, expDay: 10, expNight: 99 }],
    });

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T15:00:00Z"));

    const msg = await runBang(handlers, "!calculate", "perf 1 21");
    const replyArg = replyText(msg);
    expect(replyArg).toContain("DayGym");
    expect(replyArg).toContain("**2** × 10");
    expect(replyArg).not.toContain("× 99");

    vi.useRealTimers();
    __testables.setTrainerTable(null);
  });

  it("long trainer plans send every step and warning across embed pages", async () => {
    const trainers = Array.from({ length: 40 }, (_, i) => ({
      name: `Gym ${i + 1} ${"x".repeat(80)}`,
      number: i + 1,
      expDay: 2 ** i,
      expNight: 2 ** i,
    }));
    __testables.setTrainerTable({ data: trainers });
    const msg = await runBang(handlers, "!calculate", `perf 1 ${2 ** 40}`);
    expect(msg.reply.mock.calls.length).toBeGreaterThan(1);
    for (const trainer of trainers) expect(replyText(msg)).toContain(trainer.name);
    expect(replyText(msg)).toContain("Step 40");
    expect(replyText(msg)).toContain("Update 5/14/23");
    expect(firstEmbed(msg).fields.slice(0, 3).map((field) => field.name)).toEqual([
      "Current EXP", "Target EXP", "EXP to gain",
    ]);
    __testables.setTrainerTable(null);
  });

  it("perf uses nighttime exp values", async () => {
    __testables.setTrainerTable({
      data: [{ name: "NightGym", number: 10, expDay: 10, expNight: 20 }],
    });

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-02T03:00:00Z"));

    const msg = await runBang(handlers, "!calculate", "perf 1 41");
    const replyArg = replyText(msg);
    expect(replyArg).toContain("NightGym");
    expect(replyArg).toContain("**2** × 20");
    expect(replyArg).not.toContain("× 10");

    vi.useRealTimers();
    __testables.setTrainerTable(null);
  });

  it("perf handles formatted numbers with commas/underscores", async () => {
    __testables.setTrainerTable({
      data: [{ name: "CommaGym", number: 11, expDay: 25, expNight: 25 }],
    });

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T15:00:00Z"));

    const msg = await runBang(handlers, "!calculate", "perf 1,000 1_050");
    const replyArg = replyText(msg);
    expect(replyArg).toContain("CommaGym");
    expect(replyArg).toContain("**2** × 25");

    vi.useRealTimers();
    __testables.setTrainerTable(null);
  });

  it("perf supports a highest gym filter", async () => {
    __testables.setTrainerTable({
      data: [
        { name: "TrainerA", number: 1, expDay: 10, expNight: 10 },
        { name: "TrainerB", number: 2, expDay: 6, expNight: 6 },
        { name: "TrainerC", number: 3, expDay: 1, expNight: 1 },
      ],
    });

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T15:00:00Z"));

    const msg = await runBang(handlers, "!calculate", "perf 1 21 2");
    const replyArg = replyText(msg);
    expect(replyArg).toContain("TrainerB");
    expect(replyArg).toContain("TrainerC");
    expect(replyArg).not.toContain("TrainerA");

    vi.useRealTimers();
    __testables.setTrainerTable(null);
  });

  it("perf keeps top gym when highest gym is not found", async () => {
    __testables.setTrainerTable({
      data: [
        { name: "TopGym", number: 1, expDay: 10, expNight: 10 },
        { name: "MidGym", number: 2, expDay: 5, expNight: 5 },
      ],
    });

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T15:00:00Z"));

    const msg = await runBang(handlers, "!calculate", "perf 1 21 999");
    const replyArg = replyText(msg);
    expect(replyArg).toContain("TopGym");

    vi.useRealTimers();
    __testables.setTrainerTable(null);
  });

  it("perf rejects when desired exp is not greater", async () => {
    __testables.setTrainerTable({
      data: [{ name: "TrainerA", number: 1, expDay: 10, expNight: 10 }],
    });

    const msg = await runBang(handlers, "!calculate", "perf 100 100");
    const replyArg = replyText(msg);
    expect(replyArg).toContain("Desired exp must be greater");

    __testables.setTrainerTable(null);
  });

  it("perf rejects invalid highest gym arguments", async () => {
    const msg = await runBang(handlers, "!calculate", "perf 1 20 0");
    const replyArg = replyText(msg);
    expect(replyArg).toContain("Usage: `!calc perf <current_exp> <desired_exp> [highest_gym_id]`");
  });

  it("perf rejects non-numeric args with usage", async () => {
    const msg = await runBang(handlers, "!calculate", "perf nope 20");
    const replyArg = replyText(msg);
    expect(replyArg).toContain("Usage: `!calc perf <current_exp> <desired_exp> [highest_gym_id]`");
  });

  it("perf rejects too many args with usage", async () => {
    const msg = await runBang(handlers, "!calculate", "perf 1 2 3 4");
    const replyArg = replyText(msg);
    expect(replyArg).toContain("Usage: `!calc perf <current_exp> <desired_exp> [highest_gym_id]`");
  });

  it("perf responds when no trainer plan exists", async () => {
    __testables.setTrainerTable({
      data: [{ name: "TooBig", number: 1, expDay: 100, expNight: 100 }],
    });

    const msg = await runBang(handlers, "!calculate", "perf 1 50");
    const replyArg = replyText(msg);
    expect(replyArg).toContain("No valid trainer plan found");

    __testables.setTrainerTable(null);
  });

  it("perf usage includes the reference link", async () => {
    const msg = await runBang(handlers, "!calculate", "perf");
    const replyArg = replyText(msg);
    expect(replyArg).toContain("Usage: `!calc perf <current_exp> <desired_exp> [highest_gym_id]`");
    expect(replyArg).toContain("darknesspwnsu.github.io/tppc-tools/tools/perfect-exp");
  });

  it("perf handles trainer data read failures", async () => {
    const spy = vi.spyOn(fs, "readFile").mockRejectedValue(new Error("boom"));
    __testables.setTrainerTable(null);

    const msg = await runBang(handlers, "!calculate", "perf 1 20");
    const replyArg = replyText(msg);
    expect(replyArg).toContain("Trainer data is unavailable");

    spy.mockRestore();
    __testables.setTrainerTable(null);
  });

  it("findOptimalTrainers respects gap filtering and ordering", () => {
    const table = {
      data: [
        { name: "Big", number: 1, expDay: 100, expNight: 100 },
        { name: "Med", number: 2, expDay: 10, expNight: 10 },
        { name: "Small", number: 3, expDay: 3, expNight: 3 },
      ],
    };

    const { plan } = __testables.findOptimalTrainers(1, 25, table, false);
    expect(plan[0].name).toBe("Med");
    expect(plan[0].numBattles).toBe(2);
    expect(plan[1].name).toBe("Small");
  });

  it("findOptimalTrainers applies the highest gym filter", () => {
    const table = {
      data: [
        { name: "Top", number: 1, expDay: 10, expNight: 10 },
        { name: "Mid", number: 2, expDay: 6, expNight: 6 },
        { name: "Low", number: 3, expDay: 1, expNight: 1 },
      ],
    };

    const { plan } = __testables.findOptimalTrainers(1, 21, table, false, 2);
    expect(plan[0].name).toBe("Mid");
    expect(plan.some((entry) => entry.name === "Top")).toBe(false);
  });

  it("invalid numeric input is rejected silently for numeric functions", async () => {
    const m1 = await runBang(handlers, "!calculate", "e2l notanumber");
    expect(m1.reply).toHaveBeenCalledTimes(0);

    const m2 = await runBang(handlers, "!calculate", "la 100 nope 200");
    expect(m2.reply).toHaveBeenCalledTimes(0);

    const m3 = await runBang(handlers, "!calculate", "buy 0");
    expect(m3.reply).toHaveBeenCalledTimes(0);

    const m4 = await runBang(handlers, "!calculate", "ld 5");
    expect(m4.reply).toHaveBeenCalledTimes(0);
  });

  it("!calculator replies when called with empty or 'help'", async () => {
    const msg1 = await runBang(handlers, "!calculator", "");
    expect(msg1.reply).toHaveBeenCalledTimes(1);

    const msg2 = await runBang(handlers, "!calculator", "help");
    expect(msg2.reply).toHaveBeenCalledTimes(1);
  });

  it("!calculator with other args does nothing", async () => {
    const msg = await runBang(handlers, "!calculator", "nope");
    expect(msg.reply).toHaveBeenCalledTimes(0);
  });

  it("calculator math helpers are consistent", () => {
    expect(parseNum("1,234")).toBe(1234);
    expect(levelToExp(10)).toBe(1001);
    expect(expToLevel(1001)).toBe(10);
    expect(marketPriceAtLevel(2)).toBe(10 * (2 ** 3 + 1));
    expect(buyerPaysAtLevel(2, true)).toBe(Math.floor(marketPriceAtLevel(2) * 2 / 3));
    expect(sellerGetsAtLevel(2)).toBe(Math.floor(marketPriceAtLevel(2) / 2));
    expect(minLevelForTarget(100, (L) => L * 10)).toBe(10);
    expect(maxLevelForBudget(99, (L) => L * 10)).toBe(9);
    expect(levelForBuyerPays(1_000_000, false)).not.toBe(null);
    expect(levelForSellerGets(1_000_000)).not.toBe(null);
  });
});
