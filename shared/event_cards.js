import {
  ContainerBuilder, MessageFlags, SeparatorBuilder, SeparatorSpacingSize, TextDisplayBuilder,
} from "discord.js";

export const EVENT_ACCENTS = Object.freeze({
  loot: 0xd8b444,
  trivia: 0x9b85ee,
  scramble: 0x4fc4af,
  error: 0xd8756a,
});

// Scheduled reward games share a card layout, while retaining their own controls
// and lifecycle. Actions sit below the card, as in the shop's native Discord UI.
export function eventCard({ title, accent, body, footer, actions = [] }) {
  const card = new ContainerBuilder().setAccentColor(accent)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`## ${title}`));
  if (body) card.addTextDisplayComponents(new TextDisplayBuilder().setContent(body));
  if (footer) {
    card.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small));
    card.addTextDisplayComponents(new TextDisplayBuilder().setContent(footer));
  }
  return {
    flags: MessageFlags.IsComponentsV2,
    components: [card.toJSON(), ...actions.map(action => typeof action.toJSON === "function" ? action.toJSON() : action)],
    allowedMentions: { parse: [], repliedUser: false },
  };
}

// Only shorten the public recap. Every winner is still passed to the award code.
export function eventWinners(winners) {
  const displayed = winners.slice(0, 20).map(winner => `<@${winner.userId}>`).join(", ");
  const remaining = winners.length - 20;
  return remaining > 0 ? `${displayed}, and **${remaining.toLocaleString("en-US")} more**` : displayed;
}
