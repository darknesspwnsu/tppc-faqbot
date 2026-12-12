import { truncateText } from "./text_utils.js";

const DESCRIPTION_LIMIT = 4000;
const FIELD_LIMIT = 1024;
const EMBED_LIMIT = 6000;
const ACCENT = 0xf0ca67;

// Prefer a line or word boundary, but retain every character if a single line
// is longer than Discord permits. Callers supply their own Markdown formatting.
function splitText(value, limit) {
  let rest = String(value ?? "");
  const parts = [];
  while (rest.length > limit) {
    const prefix = rest.slice(0, limit);
    const paragraph = prefix.lastIndexOf("\n\n");
    const line = prefix.lastIndexOf("\n");
    const boundary = paragraph > limit / 2 ? paragraph + 1
      : line > limit / 2 ? line : prefix.lastIndexOf(" ");
    let end = boundary > limit / 2 ? boundary + 1 : limit;
    if (/[\uD800-\uDBFF]/.test(rest[end - 1])) end -= 1;
    parts.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  if (rest) parts.push(rest);
  return parts;
}

/** Native information cards, with complete lists and Discord-safe page sizes. */
export function buildInfoReplies({
  title, description, entries = [], fields = [], footer, color = ACCENT,
  thumbnail, url,
}) {
  const heading = truncateText(String(title || "Information"), 256);
  const footerText = truncateText(String(footer || ""), 1000);
  // Reserve room for the page indicator before packing fields.
  const overhead = heading.length + footerText.length + 40;
  const pages = [{ description: "", fields: [] }];
  let current = pages[0];
  const nextPage = () => {
    current = { description: "", fields: [] };
    pages.push(current);
  };

  const blocks = [description, ...entries].filter((value) => value != null && String(value).length);
  for (const block of blocks) {
    for (const part of splitText(block, DESCRIPTION_LIMIT)) {
      const separator = current.description ? "\n\n" : "";
      if (current.description.length + separator.length + part.length > DESCRIPTION_LIMIT) nextPage();
      current.description += `${current.description ? "\n\n" : ""}${part}`;
    }
  }

  // Keep summary fields alongside the first description page. If those fields
  // overflow, insert their continuation before the remaining description pages.
  let fieldPageIndex = 0;
  current = pages[0];
  for (const field of fields) {
    const name = truncateText(String(field.name || "Details"), 244);
    const parts = splitText(field.value, FIELD_LIMIT);
    for (let index = 0; index < Math.max(1, parts.length); index++) {
      const next = {
        name: index ? `${name} (continued)` : name,
        value: parts[index] || "—",
        ...(field.inline != null ? { inline: field.inline } : {}),
      };
      const used = overhead + current.description.length
        + current.fields.reduce((total, item) => total + item.name.length + item.value.length, 0);
      if (current.fields.length === 25 || used + next.name.length + next.value.length > EMBED_LIMIT) {
        current = { description: "", fields: [] };
        pages.splice(++fieldPageIndex, 0, current);
      }
      current.fields.push(next);
    }
  }

  return pages.map((page, index) => {
    const pageLabel = pages.length > 1 ? `Page ${index + 1}/${pages.length}` : "";
    const label = [footerText, pageLabel].filter(Boolean).join(" · ");
    return {
      embeds: [{
        title: heading,
        color,
        ...(url ? { url } : {}),
        ...(thumbnail ? { thumbnail: typeof thumbnail === "string" ? { url: thumbnail } : thumbnail } : {}),
        ...(page.description ? { description: page.description } : {}),
        ...(page.fields.length ? { fields: page.fields } : {}),
        ...(label ? { footer: { text: label } } : {}),
      }],
      allowedMentions: { parse: [], repliedUser: false },
    };
  });
}

export function buildInfoReply(options) {
  const replies = buildInfoReplies(options);
  if (replies.length !== 1) throw new RangeError("Use buildInfoReplies for multiple information pages.");
  return replies[0];
}
