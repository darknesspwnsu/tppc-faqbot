import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageFlags } from "discord.js";
import { registerLeaderboardButtons } from "../../shared/leaderboard_interactions.js";

vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: i => i.admin }));

function setup(customId, values, admin = false) {
  const routes = new Map();
  const dispatch = vi.fn(async (message, { beforeExecute }) => {
    await beforeExecute();
    await message.reply({ content: "first page" });
    await message.reply("second page");
    return { ok: true };
  });
  registerLeaderboardButtons({ component: (prefix, handler) => routes.set(prefix, handler) }, dispatch);
  const interaction = {
    customId, admin, guildId: "guild", channelId: "channel", user: { id: "132456789012345678" },
    message: { id: "card", createdTimestamp: Date.now() },
    isButton: () => !values, isModalSubmit: () => Boolean(values),
    fields: { getTextInputValue: name => values[name] },
    deferUpdate: vi.fn(async () => { interaction.deferred = true; }),
    deferReply: vi.fn(async () => { interaction.deferred = true; }),
    editReply: vi.fn(async () => { interaction.replied = true; }),
    showModal: vi.fn(), reply: vi.fn(), followUp: vi.fn(),
  };
  const run = (click = interaction) => routes.get(click.customId.split(":")[0] + ":")({ interaction: click });
  return { dispatch, interaction, run };
}

describe("leaderboard and info navigation", () => {
  beforeEach(() => { vi.stubEnv("ALLOWED_CHANNEL_IDS", ""); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([
    ["lb_nav:roulette:winners:u132456789012345678", "!info br"],
    ["lb_nav:speedtower:winners:u132456789012345678", "!info speed"],
    ["lb_nav:safarizone:winners:u132456789012345678", "!info safari"],
    ["lb_nav:gauntlet:winners:u132456789012345678", "!info gauntlet"],
    ["lb_nav:speedtower:hof:u132456789012345678", "!lb speedtower hof"],
    ["lb_nav:safarizone:weekly:u132456789012345678", "!lb safarizone weekly"],
    ["lb_nav:radio:lastweek:u132456789012345678", "!lb radio lastweek"],
    ["lb_nav:roulette:standings:u132456789012345678", "!lb roulette"],
    ["lb_nav:roulette:monthly:u132456789012345678", "!lb roulette monthly"],
    ["info_nav:speed:tiers:u132456789012345678", "!info speed tiers"],
    ["lb_nav:radio:standings:u132456789012345678", "!lb radio"],
    ["info_nav:tc:standings:u132456789012345678", "!lb tc"],
    ["lb_nav:tc:restrictions:u132456789012345678:p2", "!info tc"],
    ["lb_nav:radio:standings:u132456789012345678:p2-8", "!lb radio 8"],
    ["lb_nav:radio:10:u132456789012345678", "!lb radio 10"],
    ["lb_nav:tc:find:u132456789012345678", "!info tc eligible Pikachu", { query: "Pikachu" }],
  ])("switches %s on the same public card", async (id, content, values) => {
    const { run, dispatch, interaction } = setup(id, values);
    const response = { embeds: [{ title: "New view" }], components: [{ components: [{ label: "Standings" }] }] };
    dispatch.mockImplementationOnce(async (message, { beforeExecute }) => {
      await beforeExecute();
      await message.reply(response);
      return { ok: true };
    });
    await run();
    expect(dispatch.mock.calls[0][0]).toMatchObject({ content, challengePage: id.includes(":p2") ? 2 : 1 });
    expect(interaction.deferUpdate).toHaveBeenCalledOnce();
    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(response));
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(interaction.deferReply).not.toHaveBeenCalled();
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it("opens the Training Challenge eligibility form before running a command", async () => {
    const id = "info_nav:tc:find:u132456789012345678";
    const { run, dispatch, interaction } = setup(id);
    await run();
    const modal = interaction.showModal.mock.calls[0][0].toJSON();
    expect(modal.custom_id).toBe(id);
    expect(modal.components[0].components[0]).toMatchObject({ custom_id: "query", required: true });
    expect(dispatch).not.toHaveBeenCalled();
    expect(interaction.deferReply).not.toHaveBeenCalled();
  });

  it.each([
    ["lb_nav:trainers:20"], ["lb_nav:yap:overall"], ["lb_nav:pokemon:find"], ["lb_nav:trivia:5"],
    ["lb_nav:custom:find:Raid: Night"], ["lb_nav:custom:--10:Raid"], ["lb_nav:points:size", { limit: "5" }],
    ["lb_nav:radio:standings:u132456789012345678:p2-11"], ["lb_nav:roulette:standings:u132456789012345678:p2-8"],
    ["lb_nav:tc:restrictions:u132456789012345678:p0"], ["lb_nav:tc:find:u132456789012345678:p2"],
    ["info_nav:swap:find"], ["info_nav:swap:find", { query: "Pikachu" }],
    ["info_nav:gym:10"], ["info_nav:gym:size", { limit: "25" }],
    ["lb_nav:radio:factions"], ["info_nav:tc:find"], ["lb_nav:radio:size:uinvalid"],
    ["lb_nav:radio:all:u132456789012345678"], ["lb_nav:constructor:find"], ["info_nav:radio:history:u132456789012345678"],
    ["lb_nav:roulette:weekly_history:u132456789012345678"], ["info_nav:tc:history:u132456789012345678"], ["info_nav:br:daily_history:u132456789012345678"],
    ["lb_nav:custom:find"], ['lb_nav:custom:find:abc" --all'], ["lb_nav:trivia:5:abc"],
    ["lb_nav:radio:size:u132456789012345678"], ["lb_nav:radio:size:u132456789012345678", { limit: "8" }],
    ["lb_nav:radio:size:u132456789012345678:p2-8"], ["lb_nav:points:size", { limit: "0" }],
    ["lb_nav:faction:size", { limit: "1e1" }], ["info_nav:tc:find:u132456789012345678", { query: " " }],
    ["lb_nav:custom:--all:radio"], ["lb_nav:custom:size:radio", { limit: "7" }],
    ["lb_nav:pokemon:find", { limit: "21", query: "Abra" }], ["info_nav:swap:find", { query: "a\nb" }],
    ["lb_nav:radio:factions:u132456789012345678", { limit: "1" }], ["info_nav:tc:find:u132456789012345678", {}],
  ])("declines invalid or unauthorized actions privately for %s", async (id, values) => {
    const { run, dispatch, interaction } = setup(id, values);
    await run();
    expect(dispatch).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
  });

  it("guards against overlapping owner edits even when the cooldown is bypassed", async () => {
    const { run, dispatch, interaction } = setup("lb_nav:speedtower:hof:u132456789012345678");
    const other = setup("lb_nav:speedtower:tiers:u132456789012345678").interaction;
    interaction.admin = other.admin = true;
    dispatch.mockImplementation(async (message, { beforeExecute }) => {
      await beforeExecute();
      await message.reply({ embeds: [{ title: message.content }] });
      return { ok: true };
    });
    await Promise.all([run(), run(other)]);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(interaction.editReply).toHaveBeenCalledOnce();
    expect(other.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
    expect(other.editReply).not.toHaveBeenCalled();
    const next = setup("lb_nav:speedtower:tiers:u132456789012345678").interaction;
    next.admin = true;
    await run(next);
    expect(next.editReply).toHaveBeenCalledOnce();
  });

  it.each([
    ["an unavailable ranking", "Unable to load this view."],
    ["a spelling suggestion", { content: "Did you mean?", components: [{ components: [{ label: "Pikachu" }] }] }],
  ])("keeps the last good card intact on %s", async (_, payload) => {
    const { run, dispatch, interaction } = setup("lb_nav:tc:find:u132456789012345678", { query: "Pikchu" });
    dispatch.mockImplementationOnce(async (message, { beforeExecute }) => {
      await beforeExecute();
      await message.reply(payload);
      return { ok: true };
    });
    await run();
    expect(interaction.editReply).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ...(typeof payload === "string" ? { content: payload } : payload), flags: MessageFlags.Ephemeral,
    }));
  });

  it("checks the bot channel list before opening a form", async () => {
    vi.stubEnv("ALLOWED_CHANNEL_IDS", "c1, c2");
    const { run, dispatch, interaction } = setup("info_nav:tc:find:u132456789012345678");
    await run();
    expect(interaction.showModal).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
  });
});
