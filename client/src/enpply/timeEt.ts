/** The app's one clock: US Eastern (EST/EDT). Matches server/src/timeEt.ts. */
export const APP_TIME_ZONE = "America/New_York";

/** e.g. 2026/12/11 17:58:50 — any stored timestamp (old "+09:00" ones too) shown in Eastern. */
export function formatDateTime(input: string): string {
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) return input;
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: APP_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(d);
}
