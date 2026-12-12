export const CHANNEL_REFERENCE_PATTERN = /^(?:\d{17,20}|<#\d{17,20}>|#[^\s#<>]{1,100})$/;

export function parseSayArguments(raw) {
  const args = String(raw ?? "").trim().match(/^(\S+)\s+([\s\S]+)$/);
  if (!args || !CHANNEL_REFERENCE_PATTERN.test(args[1])) {
    return { ok: false, error: "Usage: `!say <channel/thread> <message>`" };
  }

  const [, reference, content] = args;
  if (content.length > 2000) {
    return { ok: false, error: "The message must be 2,000 characters or fewer." };
  }
  return { ok: true, reference, content };
}
