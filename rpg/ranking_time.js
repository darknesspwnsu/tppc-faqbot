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
