export const DEFAULT_REMINDER_MINUTES = 25;
export const MIN_REMINDER_MINUTES = 1;
export const MAX_REMINDER_MINUTES = 1440;

export type ReminderMarker = {
  sessionId: string;
  minutes: number;
  interval: number;
};

export function parseReminderMinutes(value: unknown): number | null {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : Number.NaN;

  if (
    !Number.isInteger(parsed) ||
    parsed < MIN_REMINDER_MINUTES ||
    parsed > MAX_REMINDER_MINUTES
  ) {
    return null;
  }

  return parsed;
}

export function getReminderInterval(
  startAt: number,
  minutes: number,
  now: number,
): number {
  return Math.max(0, Math.floor((now - startAt) / (minutes * 60_000)));
}

export function getNextReminderDelay(
  startAt: number,
  minutes: number,
  completedInterval: number,
  now: number,
): number {
  const currentInterval = getReminderInterval(startAt, minutes, now);
  const nextInterval = Math.max(currentInterval, completedInterval) + 1;
  return Math.max(0, startAt + nextInterval * minutes * 60_000 - now);
}

export function parseReminderMarker(value: string | null): ReminderMarker | null {
  if (!value) return null;

  try {
    const parsed = JSON.parse(value) as Partial<ReminderMarker>;
    const minutes = parseReminderMinutes(parsed.minutes);

    if (
      typeof parsed.sessionId !== "string" ||
      !parsed.sessionId ||
      !minutes ||
      !Number.isInteger(parsed.interval) ||
      (parsed.interval ?? 0) < 1
    ) {
      return null;
    }

    return {
      sessionId: parsed.sessionId,
      minutes,
      interval: parsed.interval as number,
    };
  } catch {
    return null;
  }
}

export function isReminderMarked(
  marker: ReminderMarker | null,
  sessionId: string,
  minutes: number,
  interval: number,
): boolean {
  return (
    marker?.sessionId === sessionId &&
    marker.minutes === minutes &&
    marker.interval >= interval
  );
}
