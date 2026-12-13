/**
 * The app's one clock: US Eastern (America/New_York, EST/EDT with daylight
 * saving). Timestamps, output folders (MM_DD), run ids and app ids all use it,
 * so they agree with the laptops the app is used from. It used to be JST
 * (UTC+9), which put evening runs into the next day's folder.
 *
 * Old rows keep their "+09:00" timestamps: they carry their offset, so they
 * still parse to the right instant and display in Eastern like new ones.
 */
export const APP_TIME_ZONE = "America/New_York";

const pad2 = (n: number) => String(n).padStart(2, "0");

const partsFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: APP_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

type Parts = { year: string; month: string; day: string; hour: string; minute: string; second: string };

function etParts(d: Date): Parts {
  const out: Record<string, string> = {};
  for (const p of partsFmt.formatToParts(d)) out[p.type] = p.value;
  return out as Parts;
}

/** Minutes east of UTC at that instant: -300 (EST) or -240 (EDT). */
function offsetMinutes(d: Date, p: Parts): number {
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUtc - Math.floor(d.getTime() / 1000) * 1000) / 60000);
}

/** e.g. 2026-12-11T17:58:50-05:00 */
export function nowEtIso(d = new Date()): string {
  const p = etParts(d);
  const off = offsetMinutes(d, p);
  const sign = off < 0 ? "-" : "+";
  const a = Math.abs(off);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${sign}${pad2(Math.floor(a / 60))}:${pad2(a % 60)}`;
}

/** e.g. 20261211 */
export function etYmdCompact(d = new Date()): string {
  const p = etParts(d);
  return `${p.year}${p.month}${p.day}`;
}

/** Month and day for folder paths, e.g. `12_11`. */
export function etMonthDayUnderscore(d = new Date()): string {
  const p = etParts(d);
  return `${p.month}_${p.day}`;
}

/** e.g. 175850 */
export function etHmsCompact(d = new Date()): string {
  const p = etParts(d);
  return `${p.hour}${p.minute}${p.second}`;
}
