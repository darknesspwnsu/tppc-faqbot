import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageFlags } from "discord.js";
import { registerSortbox } from "../../tools/sortbox.js";

const mocks = vi.hoisted(() => ({
  fetchPage: vi.fn(), fetchFindMyIdMatches: vi.fn(), loadUserIds: vi.fn(), sendDmBatch: vi.fn(),
}));
vi.mock("../../rpg/client_factory.js", () => ({ createRpgClientFactory: () => () => mocks }));
vi.mock("../../rpg/findmyid.js", () => ({ fetchFindMyIdMatches: mocks.fetchFindMyIdMatches }));
vi.mock("../../shared/user_ids.js", () => ({ loadUserIds: mocks.loadUserIds }));
vi.mock("../../shared/dm.js", () => ({ sendDmBatch: mocks.sendDmBatch }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: () => true }));

function profile(id, rows) {
  return `<h1 class="stage-title">Trainer #${id} - Sample</h1>
    <h2 class="page-section-heading">Full Pok&eacute;mon Box</h2>
    <ul class="profile-box-list">${rows}</ul>`;
}

async function sort(options) {
  const register = Object.assign(vi.fn(), { slash: vi.fn() });
  registerSortbox(register);
  const [, handler] = register.slash.mock.calls.find(([def]) => def.name === "sortbox");
  const interaction = {
    user: { id: "user1" }, guildId: "guild1",
    options: {
      getString: key => options[key] ?? null,
      getBoolean: key => options[key] ?? null,
    },
    deferReply: vi.fn(async () => { interaction.deferred = true; }),
    editReply: vi.fn(),
  };
  await handler({ interaction });
  expect(interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
  expect(interaction.editReply).toHaveBeenCalledTimes(1);
  return interaction.editReply.mock.calls[0][0].content;
}

function sentFiles() {
  const [{ messages, user, feature }] = mocks.sendDmBatch.mock.calls[0];
  expect(user.id).toBe("user1");
  expect(feature).toBe("sortbox");
  return messages.map(({ files: [file] }) => ({ name: file.name, text: file.attachment.toString("utf8") }));
}

describe("/sortbox with v9 profiles", () => {
  beforeEach(() => {
    vi.stubEnv("RPG_USERNAME", "test");
    vi.stubEnv("RPG_PASSWORD", "test");
    mocks.sendDmBatch.mockResolvedValue({ ok: true });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("labels only the successful ID when another profile returns the wrong trainer", async () => {
    mocks.fetchPage.mockResolvedValueOnce(profile(99, '<li class="u">Eevee (Level: 25)</li>'))
      .mockResolvedValueOnce(profile(12, '<li class="n">DarkAbra (Level: 100)</li>'));
    const result = await sort({ ids: "11,12" });
    expect(result).toContain("via DM for ID 12");
    expect(result).toContain("Skipped: 11");
    const [file] = sentFiles();
    expect(file.name).toBe("sorted-box-12.txt");
    expect(file.text).toContain("DarkAbra");
    expect(file.text).not.toContain("Eevee");
  });

  it("combines copies across distinct IDs without doubling variant prefixes or dropping forms", async () => {
    const golden = '<li class="u">GoldenDratini &#9794; (Level: 4)</li>';
    mocks.fetchPage.mockResolvedValueOnce(profile(1, golden + `
      <li class="n">ShinyCorsola (Galar) &#9792; (Level: 125)</li>
      <li class="u">Darkrai (Level: 1,999)</li>
      <li class="y">DarkDarkrai (Level: 100)</li>`))
      .mockResolvedValueOnce(profile(2, golden + `
      <li class="n">ShinyCorsola &#9792; (Level: 125)</li>
      <li class="u">GoldenDratini &#9794; (Level: 45)</li>
      <li class="u">Dragonite (?) (Level: 145)</li>`));
    const result = await sort({
      ids: "1, 2 1", combine: true, dupe_desc: true, gold_color: "orange",
      dark_color: "purple", normal_color: "blue", shiny_color: "green",
    });
    expect(result).toContain("Sent sorted BBCode");
    expect(mocks.fetchPage).toHaveBeenCalledTimes(2);
    const [file] = sentFiles();
    expect(file.name).toBe("sorted-box.txt");
    expect(file.text).toContain("[b]Golden[/b]\n[code]\n[color=orange]GoldenDratini ♂[/color] (Level: 45)\n[color=orange]GoldenDratini ♂[/color] (Level: 4) x2");
    expect(file.text).toContain("[color=green]ShinyCorsola (Galar) ♀[/color] (Level: 125)");
    expect(file.text).toContain("[color=green]ShinyCorsola ♀[/color] (Level: 125)");
    expect(file.text).toContain("[color=blue]Darkrai[/color] (Level: 1,999)");
    expect(file.text).toContain("[color=purple]DarkDarkrai[/color] (Level: 100)");
    expect(file.text).toContain("[color=blue]Dragonite (?)[/color] (Level: 145)");
    expect(file.text.match(/\(Level:/g)).toHaveLength(7);
  });

  it("splits saved boxes and filters low-level junk while keeping level 4, level 1000 and (?)", async () => {
    mocks.loadUserIds.mockResolvedValueOnce([{ id: 10 }, { id: 11 }]);
    mocks.fetchPage.mockResolvedValueOnce(profile(10, `
      <li class="u">Ralts &#9792; (Level: 5)</li>
      <li class="n">Ralts &#9792; (Level: 4)</li>
      <li class="u">Ralts &#9794; (Level: 1,000)</li>`))
      .mockResolvedValueOnce(profile(11, '<li class="n">Ralts (?) (Level: 5)</li>'));
    await sort({ all_saved: true, split_outputs: true, filter_junk: true, plain_level: true });
    const files = sentFiles();
    expect(files.map(file => file.name)).toEqual(["sorted-box-10.txt", "sorted-box-11.txt"]);
    expect(files[0].text).toContain("Ralts ♀ 4\nRalts ♂ 1,000");
    expect(files[0].text).not.toContain("Ralts ♀ 5");
    expect(files[1].text).toContain("Ralts (?) 5");
  });

  it("resolves usernames and reports a closed DM without posting the box", async () => {
    mocks.fetchFindMyIdMatches.mockResolvedValueOnce([{ id: "12", name: "Sample" }]);
    mocks.fetchPage.mockResolvedValueOnce(profile(12, '<li class="n">ShinyAbra &#9792; (Level: 202)</li>'));
    mocks.sendDmBatch.mockResolvedValueOnce({ ok: false, code: 50007 });
    const result = await sort({ rpgusername: "Sample" });
    expect(sentFiles()[0].name).toBe("sorted-box-12.txt");
    expect(result).toContain("enable DMs");
    expect(result).not.toContain("Abra");
  });

  it("asks for an ID on ambiguous trainer names without reading either profile", async () => {
    mocks.fetchFindMyIdMatches.mockResolvedValueOnce([{ id: "12", name: "Sample" }, { id: "13", name: "Sample2" }]);
    const result = await sort({ rpgusername: "Sample" });
    expect(result).toContain("Multiple trainer matches");
    expect(result).toContain("Sample — 12");
    expect(result).toContain("Sample2 — 13");
    expect(mocks.fetchPage).not.toHaveBeenCalled();
    expect(mocks.sendDmBatch).not.toHaveBeenCalled();
  });

  it("finishes the deferred response when username lookup fails", async () => {
    mocks.fetchFindMyIdMatches.mockRejectedValueOnce(new Error("page unavailable"));
    expect(await sort({ rpgusername: "Sample" })).toContain("Failed to fetch trainer matches");
    expect(mocks.sendDmBatch).not.toHaveBeenCalled();
  });
});
