import { describe, it, expect, vi } from "vitest";
import { registerDealOrNoDeal, __testables } from "../../games/deal_or_no_deal.js";

const { normalizePrizeLine, parsePrizesFromLines, unopenedIndices, otherUnopenedIndex, snapshotGame, revealAllText } =
  __testables;

describe("deal_or_no_deal helpers", () => {
  it("normalizePrizeLine handles empty and literal Empty", () => {
    expect(normalizePrizeLine("")).toBe("(empty)");
    expect(normalizePrizeLine("Empty")).toBe("(empty)");
    expect(normalizePrizeLine(" $5 ")).toBe("$5");
  });

  it("parsePrizesFromLines fills blanks as empty", () => {
    const prizes = parsePrizesFromLines("A\n\nB", 3);
    expect(prizes).toEqual(["A", "(empty)", "B"]);
  });

  it("unopenedIndices returns unopened boxes", () => {
    const game = { n: 3, boxes: [{ opened: false }, { opened: true }, { opened: false }] };
    expect(unopenedIndices(game)).toEqual([0, 2]);
  });

  it("otherUnopenedIndex finds the non-kept unopened box", () => {
    const game = {
      n: 3,
      boxes: [{ opened: false }, { opened: false }, { opened: true }],
      keptIndex: 0,
    };
    expect(otherUnopenedIndex(game)).toBe(1);
  });

  it("snapshotGame copies fields needed for reveal", () => {
    const game = {
      guildId: "g",
      channelId: "c",
      hostId: "h",
      contestantId: "p",
      n: 2,
      keptIndex: 1,
      dealTaken: true,
      boxes: [{ prize: "$1", opened: false }, { prize: "$2", opened: true }],
    };
    const snap = snapshotGame(game);
    expect(snap.hostId).toBe("h");
    expect(snap.boxes).toEqual([
      { prize: "$1", opened: false },
      { prize: "$2", opened: true },
    ]);
  });

  it("revealAllText returns a string", () => {
    const snap = {
      hostId: "h",
      contestantId: "p",
      n: 2,
      keptIndex: 0,
      dealTaken: false,
      boxes: [{ prize: "$1", opened: false }, { prize: "$2", opened: true }],
    };
    const text = revealAllText(snap);
    expect(typeof text).toBe("string");
  });
});

describe("dondoffer command cleanup", () => {
  async function setup({ start = true } = {}) {
    const commands = new Map();
    const components = new Map();
    const register = (name, handler) => commands.set(name, handler);
    register.slash = vi.fn();
    register.component = (prefix, handler) => components.set(prefix, handler);
    registerDealOrNoDeal(register);

    const channel = { id: "channel", send: vi.fn(async () => ({ id: "announcement" })) };
    if (start) {
      await components.get("dond_modal:")({
        interaction: {
          isModalSubmit: () => true,
          customId: "dond_modal:2:contestant",
          guildId: "guild",
          channel,
          user: { id: "host" },
          fields: { getTextInputValue: () => "$1\n$2" },
          reply: vi.fn(async () => {}),
        },
      });
      channel.send.mockClear();
    }

    const message = {
      guildId: "guild",
      channelId: channel.id,
      channel,
      author: { id: "host" },
      reply: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
    };
    return { offer: commands.get("!dondoffer"), message, channel };
  }

  it("posts the banker announcement before deleting the host's command", async () => {
    const { offer, message, channel } = await setup();
    let finishSend;
    channel.send.mockImplementationOnce(() => new Promise((resolve) => { finishSend = resolve; }));

    const task = offer({ message, rest: "  A GoldenPikachu  " });
    await vi.waitFor(() => expect(channel.send).toHaveBeenCalledWith("📞 **BANKER OFFER:** A GoldenPikachu"));
    expect(message.delete).not.toHaveBeenCalled();

    finishSend({ id: "offer" });
    await task;
    expect(message.delete).toHaveBeenCalledOnce();
    expect(message.reply).not.toHaveBeenCalled();
  });

  it("keeps the announcement if deleting the command fails", async () => {
    const { offer, message, channel } = await setup();
    message.delete.mockRejectedValueOnce(Object.assign(new Error("Missing Permissions"), { code: 50013 }));

    await expect(offer({ message, rest: "$100" })).resolves.toBeUndefined();
    expect(channel.send).toHaveBeenCalledExactlyOnceWith("📞 **BANKER OFFER:** $100");
    expect(message.delete).toHaveBeenCalledOnce();
    expect(message.reply).not.toHaveBeenCalled();
  });

  it("retains the command when sending the offer fails", async () => {
    const { offer, message, channel } = await setup();
    channel.send.mockRejectedValueOnce(new Error("Cannot send"));

    await expect(offer({ message, rest: "$100" })).rejects.toThrow("Cannot send");
    expect(message.delete).not.toHaveBeenCalled();
  });

  it.each(["missing game", "wrong channel", "unauthorized user", "empty offer"])(
    "retains the command for %s",
    async (reason) => {
      const { offer, message, channel } = await setup({ start: reason !== "missing game" });
      if (reason === "wrong channel") message.channelId = "other-channel";
      if (reason === "unauthorized user") message.author.id = "other-user";

      await offer({ message, rest: reason === "empty offer" ? "  " : "$100" });
      expect(channel.send).not.toHaveBeenCalled();
      expect(message.delete).not.toHaveBeenCalled();
      expect(message.reply).toHaveBeenCalledOnce();
    }
  );
});
