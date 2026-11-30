import { isAdminOrPrivileged } from "../auth.js";
import { getNgText, setNgText } from "../db.js";

const usage = "Use `!ng` to read, `!ng set <text>` to replace the shared message, or `!ng clear` to clear it.";
const allowedMentions = { parse: [], repliedUser: false };
const messageLimit = 2000;

function splitNgText(text) {
  const parts = [];
  while (text.length > messageLimit) {
    const newline = text.lastIndexOf("\n", messageLimit - 1);
    let end = newline >= 0 ? newline + 1 : messageLimit;
    if (text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--;
    parts.push(text.slice(0, end));
    text = text.slice(end);
  }
  parts.push(text);
  return parts;
}

async function showNg(message) {
  let text;
  try {
    text = await getNgText();
  } catch {
    return message.reply("I couldn’t read the NG message. Please try again.");
  }
  if (!text) return message.reply("No NG message is set.");

  const parts = splitNgText(text);
  // Discord rejects whitespace-only messages. Preserve even long blank sections.
  if (parts.some(part => !part.trim())) {
    return message.reply({ files: [{ attachment: Buffer.from(text), name: "ng.txt" }], allowedMentions });
  }
  await message.reply({ content: parts[0], allowedMentions });
  for (const content of parts.slice(1)) await message.channel.send({ content, allowedMentions });
}

async function handleNg({ message, rest = "" }) {
  const input = rest.trimStart();
  if (!input) return showNg(message);
  const match = /^(set|clear)(?:\r\n|\s|$)([\s\S]*)$/i.exec(input);
  if (!match) return message.reply(usage);
  if (!isAdminOrPrivileged(message)) {
    return message.reply("Only admins and privileged users can change the shared NG message.");
  }
  const clear = match[1].toLowerCase() === "clear";
  const text = match[2];
  if (clear && text.trim()) return message.reply("Use `!ng clear` on its own to clear the shared NG message.");
  if (!clear && !text.trim()) return message.reply("Add the message after `!ng set`. It can span multiple lines.");
  try {
    await setNgText(clear ? "" : text);
  } catch {
    return message.reply("I couldn’t save the NG change. Please try again.");
  }
  return message.reply(clear ? "Shared NG message cleared." : "Shared NG message updated.");
}

export function registerNg(register) {
  register("!ng", handleNg, "!ng — shows the current NG message", { aliases: ["!ngs"] });
}
