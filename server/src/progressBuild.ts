import { etDate, type ScheduleRow } from "./scheduleBuild.js";
import type { ApplicationLogEntry, InterviewEvent } from "./types.js";

/**
 * The Progress page: how far résumés get, from real data only.
 *
 * The unit of an interview is a Schedule row (one person + company + role),
 * not an email, so ten emails about one Elastic process count once. Rows that
 * no Tryvera résumé is linked to (agencies, older applications, jobs applied
 * outside the app) still count: the person still got the interview.
 *
 * Email tracking began on a different day for each person, so every person
 * carries `tracking_since` (their first hiring email). The page counts
 * résumés and interviews only from that day on, so résumés generated before
 * anyone was reading the replies don't pull the rate down.
 *
 * Every date here is an ET calendar day, like the Schedule.
 */

export type ProgressStage = 0 | 1 | 2 | 3 | 4 | 5;
export type ProgressOutcome = "offer" | "rejected" | "withdrew" | "no_response" | "closed" | "active";

export type ProgressProcess = {
  id: string;
  person: string;
  company: string;
  role: string;
  /** The day the process started: its first email, or its first round on an imported sheet. */
  start: string;
  /** Linked to a résumé made in Tryvera. */
  linked: boolean;
  /** Days from that résumé to `start`, when linked. */
  lag: number | null;
  /** 0 replied without an interview (a test, a form) · 1 invited · 2 held · 3 next round · 4 final · 5 offer */
  stage: ProgressStage;
  outcome: ProgressOutcome;
  /** How many interview rounds had actually taken place (passed, failed or awaiting a result). */
  held_rounds: number;
};

export type ProgressPerson = {
  key: string;
  label: string;
  initials: string;
  hue: number;
  /** First day interviews were recorded for this person: their first hiring email, or the first round on a sheet they imported. "" = nothing yet. */
  tracking_since: string;
  /** First hiring email (ET day). Rejections are only known from here on. */
  emails_since: string;
};

export type ProgressResponse = {
  today: string;
  people: ProgressPerson[];
  /** Résumés made per person per day (failed generations left out). */
  resumes: { p: string; d: string; n: number }[];
  processes: ProgressProcess[];
  /** Companies that only ever sent a rejection: a reply, but no interview. One per person + company. */
  rejections: { p: string; d: string; company: string }[];
  /** Profiles whose inbox has no hiring emails, so their résumés can't be measured. */
  untracked: { label: string; resumes: number }[];
};

const REACHED = new Set(["ask", "pending", "sched", "wait", "done", "failed"]);
const HAPPENED = new Set(["wait", "done", "failed"]);

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

const dayCache = new Map<string, string>();
/** ET day of a timestamp, cached: Intl formatting is the slow part at ~4,000 rows. */
function etDay(iso: string): string {
  if (!iso) return "";
  let d = dayCache.get(iso);
  if (d === undefined) {
    d = Number.isNaN(Date.parse(iso)) ? "" : etDate(iso);
    dayCache.set(iso, d);
  }
  return d;
}

const daysBetween = (a: string, b: string) => Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 86400_000);

/** How far one interview process got, read off its rounds. */
export function stageOf(row: ScheduleRow, today: string): { stage: ProgressStage; held: number } {
  const reached = row.rounds.map((r, i) => ({ r, i })).filter(({ r }) => REACHED.has(r.state));
  // A round took place when it's passed, or when its date has come and it's
  // awaiting a result or failed. A rejection with no date may have come
  // before any meeting, so it isn't counted as one.
  const held = reached.filter(({ r }) => r.state === "done" || (HAPPENED.has(r.state) && (r.date ? r.date <= today : r.state === "wait"))).length;
  if (row.offer) return { stage: 5, held };
  if (!reached.length) return { stage: 0, held };
  const final = REACHED.has(row.rounds[3]?.state ?? "none");
  // Moved past the first interview: a second round started, or the first one was passed.
  const next = reached.length >= 2 || reached[0].r.state === "done";
  if (final && (next || held > 0)) return { stage: 4, held };
  if (next) return { stage: 3, held };
  if (held > 0) return { stage: 2, held };
  return { stage: 1, held };
}

export function outcomeOf(row: ScheduleRow): ProgressOutcome {
  if (row.offer) return "offer";
  if (row.closed === "I withdrew") return "withdrew";
  if (row.rounds.some((r) => r.state === "failed")) return "rejected";
  if (row.closed === "No response") return "no_response";
  if (row.closed) return "closed";
  return "active";
}

/** The day a process started: its earliest email, else its earliest round. */
function startOf(row: ScheduleRow, events: Map<string, InterviewEvent>): string {
  const days: string[] = [];
  for (const id of row.email_ids) {
    const e = events.get(id);
    if (e) days.push(etDay(e.received_at));
  }
  if (row.from_sheet || !days.length) {
    for (const r of row.rounds) {
      if (r.date) days.push(r.date);
      else if (r.at) days.push(etDay(r.at));
    }
  }
  const valid = days.filter(Boolean).sort();
  return valid[0] ?? row.last_activity ?? "";
}

export type ProgressInput = {
  rows: ScheduleRow[];
  events: InterviewEvent[];
  apps: ApplicationLogEntry[];
  /** Inbox → person; only people the viewer may see. */
  persons: Map<string, { label: string; initials: string; hue: number; profile_ids: string[] }>;
  /** Profiles the viewer may see that belong to no inbox. */
  loneProfiles: { id: string; label: string }[];
  today: string;
};

export function buildProgress(input: ProgressInput): ProgressResponse {
  const { rows, events, apps, persons, today } = input;
  const evById = new Map(events.map((e) => [e.id, e]));

  const personOfProfile = new Map<string, string>();
  for (const [key, p] of persons) for (const id of p.profile_ids) personOfProfile.set(id, key);

  // When each inbox started being read.
  const since = new Map<string, string>();
  for (const e of events) {
    if (!persons.has(e.to_addr)) continue;
    const d = etDay(e.received_at);
    if (d && (!since.has(e.to_addr) || d < since.get(e.to_addr)!)) since.set(e.to_addr, d);
  }

  // Résumés per person per day.
  const appDay = new Map<string, string>();
  const perDay = new Map<string, number>();
  const loneCounts = new Map<string, number>();
  const lone = new Map(input.loneProfiles.map((l) => [l.id, l.label]));
  for (const a of apps) {
    if (a.status === "failed") continue;
    const d = etDay(a.created_at);
    if (!d) continue;
    appDay.set(a.id, d);
    const p = personOfProfile.get(a.resume_profile ?? "");
    if (p) {
      const k = `${p}\u0000${d}`;
      perDay.set(k, (perDay.get(k) ?? 0) + 1);
    } else if (lone.has(a.resume_profile ?? "")) {
      loneCounts.set(a.resume_profile!, (loneCounts.get(a.resume_profile!) ?? 0) + 1);
    }
  }
  const resumes = [...perDay].map(([k, n]) => {
    const [p, d] = k.split("\u0000");
    return { p, d, n };
  });

  const processes: ProgressProcess[] = [];
  const withRow = new Set<string>();
  for (const row of rows) {
    if (row.removed || !persons.has(row.person)) continue;
    const start = startOf(row, evById);
    if (!start) continue;
    const { stage, held } = stageOf(row, today);
    const applied = row.application_id ? appDay.get(row.application_id) : undefined;
    const lag = applied && start >= applied ? daysBetween(applied, start) : null;
    withRow.add(`${row.person}\u0000${norm(row.company)}`);
    processes.push({
      id: row.id,
      person: row.person,
      company: row.company,
      role: row.role,
      start,
      linked: Boolean(row.application_id),
      lag,
      stage,
      outcome: outcomeOf(row),
      held_rounds: held,
    });
  }

  // Rejections from companies that never booked an interview: one per person + company, earliest.
  const rej = new Map<string, { p: string; d: string; company: string }>();
  for (const e of events) {
    if (e.verdict !== "REJECTION" || !persons.has(e.to_addr) || e.match_status === "ignored") continue;
    const c = norm(e.company || "");
    if (!c) continue;
    const k = `${e.to_addr}\u0000${c}`;
    if (withRow.has(k)) continue;
    const d = etDay(e.received_at);
    const cur = rej.get(k);
    if (!cur || d < cur.d) rej.set(k, { p: e.to_addr, d, company: e.company });
  }

  const people: ProgressPerson[] = [...persons]
    .map(([key, p]) => {
      const email = since.get(key) ?? "";
      const sheet = processes.filter((x) => x.person === key && x.id.startsWith("sheet:")).map((x) => x.start).sort()[0] ?? "";
      const first = [email, sheet].filter(Boolean).sort()[0] ?? "";
      return { key, label: p.label, initials: p.initials, hue: p.hue, tracking_since: first, emails_since: email };
    })
    .sort((a, b) => a.label.localeCompare(b.label));

  // People with an inbox but no emails yet count as untracked too.
  const untracked = [
    ...people
      .filter((p) => !p.tracking_since)
      .map((p) => ({ label: p.label, resumes: resumes.filter((r) => r.p === p.key).reduce((n, r) => n + r.n, 0) })),
    ...[...loneCounts].map(([id, n]) => ({ label: lone.get(id)!, resumes: n })),
  ].filter((u) => u.resumes > 0);

  return {
    today,
    people: people.filter((p) => p.tracking_since),
    resumes,
    processes,
    rejections: [...rej.values()],
    untracked,
  };
}
