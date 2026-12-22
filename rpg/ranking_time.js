import { DateTime } from "luxon";

export const TRAINING_CHALLENGE_RESET_HOUR = 9;

export function tppcTime(nowMs = Date.now()) {
  return DateTime.fromMillis(nowMs, { zone: "America/New_York" });
}

// Rankings are a daily snapshot. The contest and its restrictions reset later.
export function rankingSnapshotMs(hour, nowMs = Date.now()) {
  const now = tppcTime(nowMs);
  const today = now.startOf("day").set({ hour });
  return (now < today ? today.minus({ days: 1 }) : today).toMillis();
}

export function trainingChallengeResetMs(nowMs = Date.now()) {
  const now = tppcTime(nowMs);
  const sunday = now.minus({ days: now.weekday % 7 }).startOf("day").set({ hour: TRAINING_CHALLENGE_RESET_HOUR });
  return (now < sunday ? sunday.minus({ weeks: 1 }) : sunday).toMillis();
}

export function formatCacheAge(updatedAtMs) {
  if (!updatedAtMs) return "";
  const diffMs = Date.now() - updatedAtMs;
  if (!Number.isFinite(diffMs) || diffMs < 0) return "";
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return "cached just now";
  if (mins < 60) return `cached ${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `cached ${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `cached ${days}d ago`;
}
