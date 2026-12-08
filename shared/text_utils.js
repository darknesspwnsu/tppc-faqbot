// Discord text budgets use UTF-16 units. Keep that budget while preserving
// complete Unicode code points and marking shortened text with an ellipsis.
export function truncateText(value, maxLength) {
  if (!Number.isInteger(maxLength) || maxLength < 0) throw new RangeError("Text length must be a non-negative integer.");
  if (maxLength === 0) return "";
  const text = String(value ?? "").toWellFormed();
  if (text.length <= maxLength) return text;
  let end = maxLength - 1;
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1])) end -= 1;
  return `${text.slice(0, end)}…`;
}
