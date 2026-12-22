import { MessageFlags } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerFindMyId } from "../../rpg/findmyid.js";

const fetchForm = vi.hoisted(() => vi.fn());
vi.mock("../../rpg/rpg_client.js", () => ({ RpgClient: class { fetchForm = fetchForm; } }));

async function search(name) {
  const register = Object.assign(vi.fn(), { slash: vi.fn() });
  registerFindMyId(register);
  const [def, handler] = register.slash.mock.calls[0];
  expect(def.name).toBe("findmyid");
  const interaction = {
    options: { getString: key => key === "name" ? name : null },
    reply: vi.fn(),
    deferReply: vi.fn(),
    editReply: vi.fn(),
  };
  await handler({ interaction });
  return interaction;
}

describe("/findmyid", () => {
  beforeEach(() => {
    vi.stubEnv("RPG_USERNAME", "test");
    vi.stubEnv("RPG_PASSWORD", "test");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("defers privately before the form request and returns all matching trainers", async () => {
    fetchForm.mockResolvedValueOnce(`<ul class="trainer-matches">
      <li><a href="/profile.php?id=15">Ace &amp; Co.</a> (Trainer ID: 15)</li>
      <li><a href="/profile.php?id=24">Ace &amp; Co. Vault</a> (Trainer ID: 24)</li>
    </ul>`);
    const interaction = await search("  Ace & Co.  ");
    expect(interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.deferReply).toHaveBeenCalledBefore(fetchForm);
    expect(fetchForm).toHaveBeenCalledExactlyOnceWith("https://www.tppcrpg.net/view_profile.php", expect.any(URLSearchParams));
    expect(fetchForm.mock.calls[0][1].toString()).toBe("Trainer=Ace+%26+Co.");
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith({
      content: "☑️ Matches found!\n• Ace & Co. — 15\n• Ace & Co. Vault — 24",
      allowedMentions: { parse: [] },
    });
  });

  it.each([
    ['<ul class="trainer-matches"><li><a href="/profile.php?id=15">Ace</a></li></ul>', "Match found! Ace — 15"],
    ['<h2 class="trainer-search-heading">Searching Trainer Names For "Ace"</h2>', 'No trainer matches found for "Ace"'],
  ])("finishes single and empty searches privately", async (html, expected) => {
    fetchForm.mockResolvedValueOnce(html);
    const interaction = await search("Ace");
    expect(interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply.mock.calls[0][0].content).toContain(expected);
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  it("edits a deferred search on failure instead of acknowledging twice", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchForm.mockRejectedValueOnce(new Error("timeout"));
    const interaction = await search("Ace");
    expect(interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply.mock.calls[0][0].content).toContain("Failed to fetch trainer matches");
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  it("rejects blank input privately without a request", async () => {
    const interaction = await search("  ");
    expect(interaction.reply).toHaveBeenCalledExactlyOnceWith({
      content: "Please provide a trainer name.", flags: MessageFlags.Ephemeral,
    });
    expect(fetchForm).not.toHaveBeenCalled();
  });
});
