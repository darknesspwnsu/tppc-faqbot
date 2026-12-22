import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageFlags, MessageFlagsBitField } from "discord.js";
import { registerLeaderboardButtons } from "../../shared/leaderboard_interactions.js";

vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: interaction => interaction.admin || interaction.privileged }));

const owner = "132456789012345678";
const reader = "232456789012345678";
const LB = `lb_nav:radio:factions:u${owner}`;
const INFO = `info_nav:speed:tiers:u${owner}`;
const ELIGIBILITY = `lb_nav:tc:find:u${owner}`;
const eligibilityQuery = { query: "Pikachu" };
const readerLB = `lb_nav:radio:factions:u${reader}`;
const lifetime = 5 * 60_000;
let sequence = 0n;
let channelId;

function card(createdTimestamp = Date.now()) {
  // Keep Discord's snowflake timestamp consistent with message.createdTimestamp.
  const id = ((BigInt(createdTimestamp - 1420070400000) << 22n) + ++sequence).toString();
  const user = { id: "bot", bot: true };
  const message = {
    id, createdTimestamp, flags: new MessageFlagsBitField(), client: { user }, author: user,
    edit: vi.fn(async payload => Object.assign(message, payload)),
  };
  return message;
}

function action(customId, { message = card(), user = owner, channel = channelId, values } = {}) {
  message.components ??= [{ components: [{ customId }] }];
  const interaction = {
    customId, message, createdTimestamp: Date.now(),
    guildId: "112345678901234567", channelId: channel, user: { id: user },
    isButton: () => !values, isModalSubmit: () => Boolean(values),
    fields: { getTextInputValue: key => values[key] },
    showModal: vi.fn(), reply: vi.fn(), followUp: vi.fn(),
    update: vi.fn(async payload => {
      interaction.replied = true;
      Object.assign(message, payload);
    }),
    deferReply: vi.fn(),
    deferUpdate: vi.fn(async () => { interaction.deferred = true; }),
    editReply: vi.fn(async payload => {
      interaction.replied = true;
      return Object.assign(message, payload);
    }),
  };
  return interaction;
}

function setup({ delay = 0, components } = {}) {
  const routes = new Map();
  const listener = vi.fn();
  const dispatch = vi.fn(async (message, { beforeExecute }) => {
    await beforeExecute();
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    await message.reply({ embeds: [{ title: "Standings" }], ...(components && { components }) });
    return { ok: true };
  });
  registerLeaderboardButtons({ component: (prefix, handler) => routes.set(prefix, handler), listener }, dispatch);
  const run = interaction => routes.get(interaction.customId.split(":")[0] + ":")({ interaction });
  return { run, dispatch, onMessage: listener.mock.calls[0][0] };
}

function replyVisibility(interaction) {
  return [interaction.reply, interaction.deferReply, interaction.followUp]
    .flatMap(fn => fn.mock.calls)
    .map(([payload]) => Number(payload?.flags) & MessageFlags.Ephemeral ? "private" : "public");
}

function expectPrivateRejection(interaction) {
  expect(interaction.showModal).not.toHaveBeenCalled();
  expect(interaction.editReply).not.toHaveBeenCalled();
  expect(replyVisibility(interaction)).toEqual(["private"]);
}

function expectInPlace(interaction) {
  expect(interaction.deferUpdate).not.toHaveBeenCalled();
  expect(interaction.editReply).not.toHaveBeenCalled();
  expect(interaction.update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    embeds: [expect.objectContaining({ title: "Standings" })],
  }));
  expect(replyVisibility(interaction)).toEqual([]);
}

describe("public leaderboard and info shortcut lifetime", () => {
  beforeEach(() => {
    vi.stubEnv("ALLOWED_CHANNEL_IDS", "");
    vi.useFakeTimers().setSystemTime(new Date("2026-12-22T16:00:00Z"));
    channelId = (122345678901234567n + ++sequence).toString();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each([LB, INFO])("expires %s five minutes after the original post, even across restarts", async id => {
    const message = card();
    const first = setup();
    vi.advanceTimersByTime(lifetime - 1);
    const valid = action(id, { message });
    await first.run(valid);
    expect(first.dispatch).toHaveBeenCalledOnce();
    expectInPlace(valid);

    vi.advanceTimersByTime(1);
    const restarted = setup();
    const stale = action(id, { message, user: reader });
    await restarted.run(stale);
    expect(restarted.dispatch).not.toHaveBeenCalled();
    expect(stale.update).toHaveBeenCalledExactlyOnceWith({ components: [] });
    expectPrivateRejection(stale);
  });

  it.each([LB, INFO, `${LB}:p2`])("retains the owner of %s across restarts without charging other readers", async id => {
    const first = setup();
    const message = { ...card(), components: [{ components: [{ customId: id }] }] };
    first.onMessage({ message });

    const { run, dispatch } = setup();
    const blocked = action(id, { message, user: reader });
    await run(blocked);
    expectPrivateRejection(blocked);
    expect(blocked.update).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();

    const ownCard = action(readerLB, { user: reader });
    await run(ownCard);
    expectInPlace(ownCard);
    const original = action(id, { message });
    await run(original);
    expectInPlace(original);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("checks the original owner when opening and submitting a form after restart", async () => {
    const first = setup();
    const open = action(ELIGIBILITY);
    await first.run(open);
    const id = open.showModal.mock.calls[0][0].toJSON().custom_id;
    const { run, dispatch } = setup();
    const foreign = { message: open.message, user: reader };
    for (const blocked of [action(ELIGIBILITY, foreign), action(id, { ...foreign, values: eligibilityQuery })]) {
      await run(blocked);
      expectPrivateRejection(blocked);
      expect(blocked.update).not.toHaveBeenCalled();
    }
    expect(dispatch).not.toHaveBeenCalled();
    const ownCard = action(readerLB, { user: reader });
    await run(ownCard);
    expectInPlace(ownCard);
    const submit = action(id, { message: open.message, values: eligibilityQuery });
    await run(submit);
    expectInPlace(submit);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("removes just the buttons on our own ordinary replies at the original deadline", async () => {
    const { onMessage } = setup();
    const message = { ...card(Date.now() - 1_000), components: [{ components: [{ customId: LB }] }] };
    onMessage({ message });
    onMessage({ message: { ...message, author: { id: "another", bot: true } } });
    onMessage({ message: { ...message, components: [{ components: [{ url: "https://wiki.tppc.info" }] }] } });
    onMessage({ message: { ...message, webhookId: "application" } });
    await vi.advanceTimersByTimeAsync(lifetime - 1_001);
    expect(message.edit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(message.edit).toHaveBeenCalledExactlyOnceWith({ components: [] });
  });

  it("keeps the original cleanup deadline when switching to Winner’s Circle in place", async () => {
    const winners = `lb_nav:gauntlet:winners:u${owner}`;
    const { run, onMessage } = setup({ components: [{ components: [{ custom_id: `lb_nav:gauntlet:standings:u${owner}` }] }] });
    const message = { ...card(), components: [{ components: [{ customId: winners }] }] };
    onMessage({ message });
    await vi.advanceTimersByTimeAsync(lifetime - 10_000);
    const click = action(winners, { message });
    await run(click);
    expectInPlace(click);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(message.edit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(message.edit).toHaveBeenCalledExactlyOnceWith({ components: [] });
    await vi.advanceTimersByTimeAsync(lifetime);
    expect(message.edit).toHaveBeenCalledOnce();
  });

  it("does not restore expired buttons when a slow tab completes after cleanup", async () => {
    const { run, onMessage, dispatch } = setup({
      delay: 2_000, components: [{ components: [{ custom_id: `lb_nav:radio:standings:u${owner}` }] }],
    });
    const message = card(Date.now() - lifetime + 1_000);
    const click = action(LB, { message });
    onMessage({ message });
    const inFlight = run(click);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(click.deferUpdate).toHaveBeenCalledOnce();
    expect(click.editReply).not.toHaveBeenCalled();
    expect(message.edit).toHaveBeenCalledExactlyOnceWith({ components: [] });
    await vi.advanceTimersByTimeAsync(1_000);
    await inFlight;
    expect(message.components).toEqual([]);
    expectPrivateRejection(click);
  });

  it("rejects unknown tabs privately without overwriting the original embed", async () => {
    const { run, dispatch } = setup();
    const invalid = action(`lb_nav:radio:unknown:u${owner}`);
    await run(invalid);
    expect(dispatch).not.toHaveBeenCalled();
    expectPrivateRejection(invalid);
  });

  it("refuses modal submissions with no source message and privately handles failed cleanup", async () => {
    const { run, dispatch } = setup();
    const submit = action(ELIGIBILITY, { values: eligibilityQuery });
    submit.message = null;
    await run(submit);
    expectPrivateRejection(submit);
    const stale = action(LB, { message: card(Date.now() - lifetime) });
    stale.update.mockRejectedValue(new Error("Message deleted"));
    await run(stale);
    expectPrivateRejection(stale);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("checks the original message age when opening and submitting a form", async () => {
    const { run, dispatch } = setup();
    const message = card(Date.now() - lifetime + 1_000);
    const open = action(ELIGIBILITY, { message });
    await run(open);
    expect(open.showModal).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1_001);
    const submit = action(open.showModal.mock.calls[0][0].toJSON().custom_id, { message, values: eligibilityQuery });
    const reopen = action(ELIGIBILITY, { message, user: reader });
    await run(submit);
    await run(reopen);
    expect(dispatch).not.toHaveBeenCalled();
    expectPrivateRejection(submit);
    expectPrivateRejection(reopen);
  });

  it("allows immediate form submission and applies the cooldown to the resulting command", async () => {
    const { run, dispatch } = setup();
    const open = action(ELIGIBILITY);
    await run(open);
    expect(dispatch).not.toHaveBeenCalled();
    const id = open.showModal.mock.calls[0][0].toJSON().custom_id;
    const submit = action(id, { message: open.message, values: eligibilityQuery });
    await run(submit);
    expectInPlace(submit);
    const blocked = action(INFO);
    await run(blocked);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0][0].content).toBe("!info tc eligible Pikachu");
    expectPrivateRejection(blocked);
  });

  it("rechecks the cooldown if another click runs while a form is open", async () => {
    const { run, dispatch } = setup();
    const open = action(ELIGIBILITY);
    await run(open);
    const id = open.showModal.mock.calls[0][0].toJSON().custom_id;
    await run(action(INFO));
    const submit = action(id, { message: open.message, values: eligibilityQuery });
    await run(submit);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0][0].content).toBe("!info speed tiers");
    expectPrivateRejection(submit);
  });

  it("shares the two-second cooldown across cards and commands for just that user and channel", async () => {
    const { run, dispatch } = setup();
    await run(action(INFO));
    await run(action(readerLB, { user: reader }));
    await run(action(LB, { channel: "332456789012345678" }));
    expect(dispatch).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(1_999);
    const blocked = action(LB);
    await run(blocked);
    expect(dispatch).toHaveBeenCalledTimes(3);
    expectPrivateRejection(blocked);
    expect(blocked.reply.mock.calls[0][0].content).toContain("1s");
    vi.advanceTimersByTime(1);
    await run(action(LB));
    expect(dispatch).toHaveBeenCalledTimes(4);
  });

  it.each(["admin", "privileged"])("skips cooldowns for %s users but still enforces the panel owner", async role => {
    const { run, dispatch } = setup();
    for (const id of [LB, INFO, LB]) {
      const allowed = action(id);
      allowed[role] = true;
      await run(allowed);
      expectInPlace(allowed);
    }
    const foreign = action(readerLB);
    foreign[role] = true;
    await run(foreign);
    expectPrivateRejection(foreign);
    expect(foreign.reply.mock.calls[0][0].content).toContain("Only the person");
    expect(dispatch).toHaveBeenCalledTimes(3);
  });

  it("delivers only one command when the same reader clicks two cards concurrently", async () => {
    const { run, dispatch } = setup();
    const clicks = [action(LB), action(INFO)];
    await Promise.all(clicks.map(run));
    expect(dispatch).toHaveBeenCalledOnce();
    const successful = clicks.find(click => click.update.mock.calls.length);
    expectInPlace(successful);
    expectPrivateRejection(clicks.find(click => click !== successful));
  });
});
