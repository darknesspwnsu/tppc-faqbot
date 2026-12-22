import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MessageFlags } from "discord.js";

const dbMocks = vi.hoisted(() => ({
  getSavedId: vi.fn(),
  getUserText: vi.fn(),
}));

const findMyIdMocks = vi.hoisted(() => ({
  fetchFindMyIdMatches: vi.fn(),
}));

const rpgMocks = vi.hoisted(() => ({
  fetchPage: vi.fn(),
}));

const authMocks = vi.hoisted(() => ({
  isAdminOrPrivileged: vi.fn(() => true),
}));

vi.mock("../../db.js", () => dbMocks);
vi.mock("../../rpg/findmyid.js", () => findMyIdMocks);
vi.mock("../../auth.js", () => authMocks);
vi.mock("../../shared/metrics.js", () => ({ metrics: { increment: vi.fn(), incrementExternalFetch: vi.fn(), incrementSchedulerRun: vi.fn() } }));
vi.mock("../../rpg/rpg_client.js", () => ({
  RpgClient: class {
    fetchPage(...args) {
      return rpgMocks.fetchPage(...args);
    }
  },
}));

import { registerViewbox } from "../../rpg/viewbox.js";

function makeRegister() {
  const calls = [];
  const register = (name, handler, help, opts) => {
    calls.push({ name, handler, help, opts });
  };
  register.expose = (cfg) => calls.push(cfg);
  register.slash = (def, handler) => calls.push({ name: def.name, handler, def });
  register.component = (prefix, handler) => calls.push({ prefix, handler });
  register.calls = calls;
  return register;
}

function getSlashHandler(register, name) {
  return register.calls.find((c) => c.name === name && c.handler)?.handler;
}

function makeInteraction({
  id = "",
  rpgusername = "",
  filter = "all",
  user = null,
} = {}) {
  const interaction = {
    guildId: "g1",
    deferred: false,
    replied: false,
    user: {
      id: "u1",
      send: vi.fn(async () => ({})),
    },
    member: { id: "u1" },
    options: {
      getString: (key) => {
        if (key === "id") return id || null;
        if (key === "rpgusername") return rpgusername || null;
        if (key === "filter") return filter || null;
        return null;
      },
      getUser: (key) => (key === "user" ? user : null),
    },
    editReply: vi.fn(async () => ({})),
    followUp: vi.fn(async () => ({})),
    reply: vi.fn(async () => ({})),
  };
  interaction.deferReply = vi.fn(async () => {
    interaction.deferred = true;
  });
  return interaction;
}

function extractRowData(components) {
  const rows = components || [];
  return rows.flatMap((row) => row.toJSON().components);
}

function profile(id, rows) {
  return `<h1 class="stage-title">Trainer #${id} - Amber Sky</h1>
    <h2 class="page-section-heading">Full Pok&eacute;mon Box</h2>
    <ul class="profile-box-list">${rows}</ul>`;
}

async function startViewbox(options) {
  const register = makeRegister();
  registerViewbox(register);
  const interaction = makeInteraction(options);
  await getSlashHandler(register, "viewbox")({ interaction });
  expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
  const [prompt] = interaction.editReply.mock.calls[0];

  // Use the actual prompt so the handler has to recover the filter and target.
  async function press(label, userId = interaction.user.id) {
    const button = extractRowData(prompt.components).find(item => item.label === label);
    const click = makeInteraction();
    click.user.id = userId;
    click.member.id = userId;
    click.customId = button.custom_id;
    click.message = prompt;
    click.update = vi.fn(async () => { click.replied = true; });
    click.deferUpdate = vi.fn(async () => { click.deferred = true; });
    const component = register.calls.find(item => item.prefix && click.customId.startsWith(item.prefix));
    await component.handler({ interaction: click });
    return click;
  }

  return { interaction, prompt, press };
}

function expectDisabled(click) {
  const [update] = click.update.mock.calls[0];
  const buttons = extractRowData(update.components);
  expect(buttons).toHaveLength(extractRowData(click.message.components).length);
  for (const button of buttons) expect(button.disabled).toBe(true);
}

describe("rpg viewbox slash", () => {
  const envSnapshot = { ...process.env };

  beforeEach(() => {
    dbMocks.getSavedId.mockReset();
    dbMocks.getUserText.mockReset();
    findMyIdMocks.fetchFindMyIdMatches.mockReset();
    rpgMocks.fetchPage.mockReset();
    authMocks.isAdminOrPrivileged.mockReset();
    authMocks.isAdminOrPrivileged.mockReturnValue(true);
    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";
  });

  afterEach(() => {
    process.env = { ...envSnapshot };
  });

  it("prompts for ID selection when tagged user has multiple IDs", async () => {
    const register = makeRegister();
    registerViewbox(register);
    const handler = getSlashHandler(register, "viewbox");

    const interaction = makeInteraction({
      user: { id: "u2" },
    });

    dbMocks.getUserText.mockResolvedValueOnce(
      JSON.stringify({
        ids: [
          { id: 111, label: "main", addedAt: 1 },
          { id: 222, label: "alt", addedAt: 2 },
        ],
      })
    );

    await handler({ interaction });

    expect(rpgMocks.fetchPage).not.toHaveBeenCalled();
    expect(interaction.deferReply).toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalled();
    const replyArg = interaction.editReply.mock.calls[0][0];
    expect(replyArg.content).toContain("<@u2>");
    const rowData = extractRowData(replyArg.components);
    const customIds = rowData.map((c) => c.custom_id);
    expect(customIds).toEqual([
      "viewbox_confirm:select:u1:111:all",
      "viewbox_confirm:select:u1:222:all",
    ]);
    const labels = rowData.map((c) => c.label);
    expect(labels).toEqual(["111 (main)", "222 (alt)"]);
  });

  it("defaults to self and fetches when one ID is saved", async () => {
    const register = makeRegister();
    registerViewbox(register);
    const handler = getSlashHandler(register, "viewbox");

    const interaction = makeInteraction();

    dbMocks.getUserText.mockResolvedValueOnce(
      JSON.stringify({ ids: [{ id: 123, label: null, addedAt: 1 }] })
    );
    rpgMocks.fetchPage.mockResolvedValueOnce(
      `<div class="Linfo"><strong>Trainer Name:</strong> Test User<br /></div>
      <ul id="allPoke"><li class="N ">Abra (Level: 5)</li></ul>`
    );

    await handler({ interaction });

    expect(rpgMocks.fetchPage).toHaveBeenCalledWith(
      "https://www.tppcrpg.net/profile.php?id=123&View=All"
    );
    expect(interaction.user.send).toHaveBeenCalledWith(
      expect.stringContaining(
        "Viewing box contents for <@u1> (RPG username: Test User | RPG ID: 123)"
      )
    );
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: "✅ Sent your box results via DM." })
    );
  });

  it("uses rpgusername lookup flow with confirmation", async () => {
    const register = makeRegister();
    registerViewbox(register);
    const handler = getSlashHandler(register, "viewbox");

    const interaction = makeInteraction({ rpgusername: "Trainer" });

    findMyIdMocks.fetchFindMyIdMatches.mockResolvedValueOnce([
      { name: "Trainer", id: 999 },
    ]);

    await handler({ interaction });

    const replyArg = interaction.editReply.mock.calls[0][0];
    expect(replyArg.content).toContain("Located ID 999");
    const rowData = extractRowData(replyArg.components);
    const customIds = rowData.map((c) => c.custom_id);
    expect(customIds).toEqual([
      "viewbox_confirm:continue:u1:999:all",
      "viewbox_confirm:cancel:u1:999:all",
    ]);
  });

  it("replies ephemerally when DMs are closed", async () => {
    const register = makeRegister();
    registerViewbox(register);
    const handler = getSlashHandler(register, "viewbox");

    const interaction = makeInteraction({ id: "123" });
    interaction.user.send.mockRejectedValueOnce({ code: 50007 });

    rpgMocks.fetchPage.mockResolvedValueOnce(
      `<ul id="allPoke"><li class="N ">Abra (Level: 5)</li></ul>`
    );

    await handler({ interaction });

    expect(interaction.editReply).toHaveBeenCalledTimes(1);
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "❌ I couldn't DM you. Please enable DMs from server members and try again.",
      })
    );
  });

  it("waits for confirmation and DMs only the matching entries from the v9 profile", async () => {
    findMyIdMocks.fetchFindMyIdMatches.mockResolvedValueOnce([{ name: "Amber Sky", id: 999 }]);
    const { interaction, press, prompt } = await startViewbox({ rpgusername: "Amber", filter: "shinydark" });
    expect(prompt.content).toContain("Amber Sky");
    expect(rpgMocks.fetchPage).not.toHaveBeenCalled();
    expect(interaction.user.send).not.toHaveBeenCalled();

    rpgMocks.fetchPage.mockResolvedValueOnce(profile(999, `
      <li class="n">ShinyAbra &#9794; (Level: 4)</li>
      <li class="u">DarkBulbasaur &#9792; (Level: 100)</li>
      <li class="u">Blastoise &#9794; (Level: 13)</li>`));
    const click = await press("Continue");
    expectDisabled(click);
    expect(rpgMocks.fetchPage).toHaveBeenCalledExactlyOnceWith("https://www.tppcrpg.net/profile.php?id=999&View=All");
    expect(click.user.send).toHaveBeenCalledTimes(1);
    const [dm] = click.user.send.mock.calls[0];
    expect(dm).toContain("Amber Sky");
    expect(dm).toContain("RPG ID: 999");
    expect(dm).toContain("ShinyAbra ♂ (Level: 4)");
    expect(dm).toContain("DarkBulbasaur ♀ (Level: 100)");
    expect(dm).not.toContain("Blastoise");
    expect(click.followUp).toHaveBeenCalledWith(expect.objectContaining({
      flags: MessageFlags.Ephemeral, content: expect.stringContaining("via DM"),
    }));
  });

  it("disables the username prompt on cancellation without fetching or sending a box", async () => {
    findMyIdMocks.fetchFindMyIdMatches.mockResolvedValueOnce([{ name: "Amber Sky", id: 999 }]);
    const { press } = await startViewbox({ rpgusername: "Amber" });
    const click = await press("Cancel");
    expectDisabled(click);
    expect(rpgMocks.fetchPage).not.toHaveBeenCalled();
    expect(click.user.send).not.toHaveBeenCalled();
  });

  it("rejects a different user privately and leaves the original confirmation active", async () => {
    findMyIdMocks.fetchFindMyIdMatches.mockResolvedValueOnce([{ name: "Amber Sky", id: 999 }]);
    const { press } = await startViewbox({ rpgusername: "Amber" });
    const click = await press("Continue", "u2");
    expect(click.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
    expect(click.update).not.toHaveBeenCalled();
    expect(rpgMocks.fetchPage).not.toHaveBeenCalled();
    expect(click.user.send).not.toHaveBeenCalled();
  });

  it("lists ambiguous username matches privately without guessing which box to fetch", async () => {
    findMyIdMocks.fetchFindMyIdMatches.mockResolvedValueOnce([
      { name: "Amber Sky", id: 999 }, { name: "Amber Star", id: 987 },
    ]);
    const { interaction, prompt } = await startViewbox({ rpgusername: "Amber" });
    expect(prompt.content).toMatch(/Amber Sky.*999/);
    expect(prompt.content).toMatch(/Amber Star.*987/);
    expect(extractRowData(prompt.components)).toHaveLength(0);
    expect(rpgMocks.fetchPage).not.toHaveBeenCalled();
    expect(interaction.user.send).not.toHaveBeenCalled();
  });

  it("preserves the tagged trainer and level filter when selecting a saved alternate ID", async () => {
    dbMocks.getUserText.mockResolvedValueOnce(JSON.stringify({
      ids: [{ id: 111, label: "main" }, { id: 222, label: "alt" }],
    }));
    const { press } = await startViewbox({ user: { id: "123456789" }, filter: "l4" });
    expect(rpgMocks.fetchPage).not.toHaveBeenCalled();
    rpgMocks.fetchPage.mockResolvedValueOnce(profile(222, `
      <li class="u">Blastoise &#9794; (Level: 4)</li>
      <li class="u">Blastoise &#9794; (Level: 13)</li>`));
    const click = await press("222 (alt)");
    expectDisabled(click);
    expect(rpgMocks.fetchPage).toHaveBeenCalledExactlyOnceWith("https://www.tppcrpg.net/profile.php?id=222&View=All");
    const [dm] = click.user.send.mock.calls[0];
    expect(dm).toContain("<@123456789>");
    expect(dm).toContain("Blastoise ♂ (Level: 4)");
    expect(dm).not.toContain("Level: 13");
  });

  it("splits large boxes into Discord-sized DMs and counts duplicates across profile classes", async () => {
    const levels = Array.from({ length: 140 }, (_, i) => i + 1);
    const rows = levels.map(level => `<li class="u">Bulbasaur &#9792; (Level: ${level})</li>`).join("");
    rpgMocks.fetchPage.mockResolvedValueOnce(profile(333, `${rows}
      <li class="n">Bulbasaur &#9792; (Level: 100)</li>
      <li class="u">Bulbasaur &#9794; (Level: 100)</li>`));
    const { interaction } = await startViewbox({ id: "333" });
    const messages = interaction.user.send.mock.calls.map(([text]) => text);
    expect(messages.length).toBeGreaterThan(1);
    for (const message of messages) expect(message.length).toBeLessThanOrEqual(2000);
    const body = messages.join("\n");
    expect(body).toContain("Bulbasaur ♀ (Level: 100) x2");
    expect(body).toContain("Bulbasaur ♂ (Level: 100)\n");
    expect(Array.from(body.matchAll(/Bulbasaur ♀ \(Level: (\d+)\)/g), match => Number(match[1]))).toEqual(levels);
  });
});
