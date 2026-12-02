import type { ApplicationLogEntry, InterviewEvent, MeetingInfo } from "./types.js";
import { normCompany, roleOverlap, rolesConflict, sameCompany } from "./interviewMatch.js";

/**
 * The interview schedule: one row per person + company + role, with a
 * date/time and state for each round (Intro, HR, Tech, Final), built from the
 * hiring emails the triage bot flagged. No model calls: the classifier already
 * named the company, role and request type; this places each email on a row
 * and a round, and reads the time out of calendar invites and the
 * classifier's own date field.
 *
 * Pure: everything it needs is passed in, so it can be re-run at any time and
 * tested against real data.
 */

export const ROUNDS = ["Intro", "HR", "Tech", "Final"] as const;

/**
 * ask: they asked you to book a time (your move). pending: the round is
 * expected but nothing is asked of you (waiting on them). sched: booked.
 * wait: the time has passed, no result yet.
 */
export type RoundState = "none" | "ask" | "pending" | "sched" | "wait" | "done" | "failed" | "skipped";
/** Where a round's value came from. "manual" is never overwritten by email. */
export type RoundSource = "" | "email" | "sheet" | "inferred" | "manual";
/**
 * `at`: when this value was set (the email's arrival, or the moment of a hand
 * edit). A hand edit is protected from emails older than it — replaying old
 * mail never undoes a correction — while newer emails still update it.
 */
export type Round = {
  state: RoundState; date: string; time: string; source: RoundSource; at?: string;
  /**
   * With "ask": reschedule = a booked time fell through (cancelled, or they
   * asked to move it); confirm = they offered a time, you say yes or no.
   */
  why?: "reschedule" | "confirm";
  /** Who the booked meeting is with, read from the calendar invite ("hansal maniar and brandi parson"). */
  with?: string;
  /** How long the booked meeting runs, in minutes, when the email says. */
  mins?: number;
  /** Join link, dial-in, guests of the booked meeting, plus the email that gave them. */
  meet?: MeetingInfo & { permalink?: string };
};

/**
 * The participants named in a calendar invite subject: "Invitation: Hansal
 * Maniar and Brandi Parson @ Fri Oct 16…" -> "hansal maniar and brandi parson".
 * Two invites with the same participants are the same meeting being moved,
 * not a new round: Lutra's recruiter call went Oct 16 -> 26 -> 23 -> 30 and was
 * read as HR passed, then Tech.
 */
function meetingWith(subject: string): string {
  const m = /(?:^|:\s)(?:updated |new )?(?:invitation|accepted|declined|tentatively accepted)(?: from an unknown sender)?:\s*(.+?)\s+@\s/i.exec(subject || "");
  return m ? m[1].toLowerCase().replace(/\s*\([^)]*\)/g, "").replace(/\s+/g, " ").trim() : "";
}

/** An assessment or take-home waiting on you. Not an interview round. */
export type RowTask = { kind: "assessment"; asked: string; at: string; email_id: string; due?: string };

export type ScheduleRow = {
  id: string;
  person: string;
  company: string;
  role: string;
  contact: string;
  /** Tryvera application created_at (YYYY-MM-DD), the sheet's applied date, or "" */
  applied: string;
  application_id: string | null;
  rounds: Round[];
  offer: boolean;
  /** Close reason ("Not remote", "Job ended", …), or null while active. */
  closed: string | null;
  note: string;
  last_activity: string;
  email_ids: string[];
  from_sheet: boolean;
  /** The latest date the sheet itself mentions; emails older than this were already reflected in it. */
  sheet_until: string;
  /** Closed automatically for going quiet (see NO_RESPONSE_DAYS), not by a person. */
  auto_closed?: boolean;
  /** Taken off the schedule by a person (a misread email, a duplicate). Kept, just hidden. */
  removed?: boolean;
  /** What each email did to this row, oldest first: what "New" on the page is made of. */
  changes?: RowChange[];
  /** An open assessment / take-home from email, until it's marked done or the process moves on. */
  task?: RowTask | null;
  /**
   * A row an email started that was later stored (on its first hand edit)
   * takes only emails from that first email on: older mail from the same
   * company belongs to an earlier application (Twilio's October rejection
   * must not reject the new Oct 21 invite once it's edited).
   */
  since?: string;
  /** When a withdrawal email closed the row (a later booking reopens it). */
  withdrew_at?: string;
};

/**
 * One email's effect on a row. new: the email started the row; booked: a
 * round got its first time; time: a booked time moved; cancelled: a booked
 * slot was cancelled; rejected / offer / advanced: as named; email: it
 * arrived but changed nothing on the row.
 */
export type RowChange = { at: string; what: "new" | "booked" | "time" | "cancelled" | "ask" | "assessment" | "rejected" | "offer" | "advanced" | "email"; round?: number };

/**
 * What a person changed by hand on one row. Rounds listed here win over every
 * email that arrived before the change; newer emails still update them.
 * `closed`: a reason closes the row, null keeps it open (a reopened row is
 * never auto-closed again), absent leaves it to the automatic rules.
 */
export type ScheduleOverride = {
  rounds?: Record<string, Round>;
  closed?: string | null;
  offer?: boolean;
  note?: string;
  /** When a person removed the row from the schedule; null = put back. */
  removed?: string | null;
  updated_at: string;
  updated_by?: string;
};

/** No email and no hand edit for longer than this closes an open row as "No response". */
export const NO_RESPONSE_DAYS = 20;

/** The close reason a withdrawal email sets (one of the page's CLOSE_REASONS). */
export const WITHDREW = "I withdrew";

/**
 * The classifier files some interview steps as SCREENING_QUESTION, which
 * never started a row, so they were on no list: Everforth's "give us a
 * preferred date and time for a call" (Nov 21) is an intro to book, and
 * Alight's "You are invited to a Screening" is a to-do like an assessment.
 * Read those as what they are. Plain forms (a PI survey, a WOTC tax form,
 * "answer these questions") stay Inbox-only. Only this build sees the
 * re-read kind; the stored email and the Inbox keep the classifier's label.
 */
const SCREEN_INVITE_RE = /\binvit\w*\b[^.;]{0,40}\b(screening|interview)\b|\b(screening|interview)\b[^.;]{0,20}\binvit\w*/i;
/** A time for a call/screen/interview, asked for outright. */
const CALL_TIME_RE = /\b(dates?|times?|slots?)\b[^.;]{0,30}\b(call|screen\w*|interview|meeting|chat)\b|\b(call|screen\w*|interview|meeting|chat)\b[^.;]{0,30}\b(dates?|times?|slots?)\b/i;
/**
 * Staffing-agency blasts ask for a time too, alongside a résumé, a rate and
 * work authorization ("Send resume… hourly rate, work authorization,
 * availability"). Measured Nov 21: ~35 of the 36 time-asking screening emails
 * were those, mostly through Dice. They are not interviews.
 */
const VENDOR_ASK_RE = /\bresume\b|\brate\b|work authori|\bform\b|\breferences\b|\bvendor\b/i;
function screeningAsRow(ev: InterviewEvent): InterviewEvent {
  if (ev.verdict !== "ACTION" || ev.kind !== "SCREENING_QUESTION") return ev;
  if (asksToBook(ev.asked) && CALL_TIME_RE.test(ev.asked) && !VENDOR_ASK_RE.test(ev.asked)) return { ...ev, kind: "SCHEDULING" };
  if (SCREEN_INVITE_RE.test(ev.subject) || SCREEN_INVITE_RE.test(ev.reason)) return { ...ev, kind: "ASSESSMENT" };
  return ev;
}

/** Emails that start or advance a row. Everything else only attaches to an existing one. */
const ROW_KINDS = new Set(["SCHEDULING", "RESCHEDULE", "NEXT_ROUND", "ASSESSMENT", "OFFER"]);
const ACTIVE: RoundState[] = ["ask", "pending", "sched", "wait"];
/** Rounds that have started (active) or been passed. */
const REACHED: RoundState[] = [...ACTIVE, "done"];

/**
 * The email asks you to book or propose a time: "Select a time…", "Share
 * availability…", "Confirm if Friday works…". Checked against every real
 * ask; "Wait for the email asking for availability" is waiting, not asking.
 */
const ASK_RE = /availab|calendly|find (a|another) time|another time|time ?slots?|booking link|proposed times?|provided times|\b(book|select|choose|pick|grab|share|provide|suggest|propose|submit|send|give|offer|let us know|reply with)\b[^.;]{0,40}\b(times?|slots?|dates?|days?)\b|\b(book|schedule|arrange|set up|set-up)\b[^.;]{0,30}\b(call|interview|chat|meeting|time|screen|conversation)\b|respond to schedule|\bconfirm if\b[^.;]{0,50}\bworks?\b|confirm (the )?(new|updated|rescheduled) (meeting |interview )?time|(^|and )reschedul\w* (the |this |our )?(call|meeting|interview|conversation)/i;
export const asksToBook = (asked: string) => !/^\s*wait\b/i.test(asked) && ASK_RE.test(asked);

/** The ask is "confirm the time we offered" rather than "pick a time". */
const CONFIRM_RE = /\bconfirm (if|whether)\b|\bconfirm (the )?(new|updated|rescheduled|proposed)\b|\bconfirm (the )?interview time|\bconfirm availability for\b[^.;]*\d/i;

/**
 * A confirmation with no time we could read ("Join the Microsoft Teams
 * meeting", "Reschedule or cancel the meeting", "your interview is coming
 * up!"): it's booked, the time is just not in the text. Checked against
 * every such email; Purpose's and Cision's bookings were showing as
 * "needs scheduling" for want of this.
 */
const BOOKED_ASK_RE = /^(attend|join)\b|manage (the |your )?(meeting|booking|interview)|reschedule or cancel|cancel or reschedule|coming up|is (now )?(scheduled|confirmed)|confirm(ed)? (your )?attendance|confirm (if|whether) (you('| a)re )?joining/i;
const BOOKED_SUBJ_RE = /\b(confirmation|confirmed|is scheduled|invitation|accepted|booked|coming up)\b/i;
/** You (or they) missed the meeting: it needs a new time. */
const MISSED_RE = /\bmissed (our|the|your|you)\b|\bwe missed\b|no[- ]show|couldn'?t (connect|reach you)|sorry we missed/i;
/**
 * "Confirm availability for the meeting or propose a reschedule", "can you
 * still make it, or do we need to reschedule?": a question about a booked
 * meeting, not a move. It stays booked until a new time or a cancel arrives
 * (Deel's Oct 30 tech interview was cleared by such a follow-up).
 */
const KEEP_OR_MOVE_RE = /\b(confirm|attend|keep|make (it|the)|still work|able to|can you)\b[^.;]{0,60}\bor\b[^.;]{0,40}\b(re-?schedul|propose|move|cancel|another time)/i;
// A reply keeps the thread's subject: "Re: Confirmed: Your Upcoming Interview" can be
// the recruiter asking to rebook the missed one (OpsLevel), so only the ask counts there.
const saysBooked = (ev: InterviewEvent) => BOOKED_ASK_RE.test(ev.asked) || (BOOKED_SUBJ_RE.test(ev.subject) && !/^\s*(re|fwd?)\s*:/i.test(ev.subject));

/** A booking whose time we never read counts as ahead for this long (people book up to two weeks out), then as over. */
const UNTIMED_BOOKING_DAYS = 14;

const ROUND_WORDS: [number, RegExp][] = [
  [3, /\bfinal\b|on-?site|\bpanel\b|\bloop\b|last round|super ?day/i],
  [2, /technical|coding|tech(nical)? (screen|interview|round|assessment)|system design|pair(ing)? (programming|session)|live code|take[- ]home|hackerrank|codesignal|codility|coderpad/i],
  [1, /hiring manager|\bhm\b|\bhr\b|people (team|partner)|culture|behaviou?ral|leadership/i],
  [0, /\bintro|recruiter|phone screen|screening call|initial|talent acquisition|first call|quick (call|chat)|exploratory/i],
];

/**
 * Job titles that contain round words: "Member of Technical Staff" is not a
 * tech interview (FirstPrinciples' intro landed on Tech), "HR Systems
 * Engineer" not an HR round, "Final Cut Pro Editor" not a final.
 */
const TITLE_WORDS_RE = /member of (the )?technical staff|technical (lead|leader|architect|director|manager|program manager|product manager|writer|consultant|specialist|support|account manager|staff)|(senior |staff |principal |lead )?technical \w+ (engineer|developer|analyst)|engineering leadership|leadership (team|role|position)|\bhr (systems|tech|technology|business partner|generalist|analyst|engineer|developer)\b/gi;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The words an email's round is read from: its subject and ask, with the job title taken out. */
export function roundText(ev: Pick<InterviewEvent, "subject" | "asked" | "role">): string {
  let text = `${ev.subject} ${ev.asked}`;
  const role = (ev.role ?? "").trim();
  // A "role" that names a meeting ("Recruiter Phone Interview") was misread from the subject: keep it.
  if (role.length >= 4 && !/interview|screen|call|chat|meeting/i.test(role)) text = text.replace(new RegExp(escapeRe(role), "gi"), " ");
  return text.replace(TITLE_WORDS_RE, " ");
}

/** Which round an email is about, from its subject and the ask; -1 if it doesn't say. */
export function detectRound(text: string, kind: string | null): number {
  for (const [i, re] of ROUND_WORDS) if (re.test(text)) return i;
  return -1;
}

const SAID_ROUND: Record<string, number> = { intro: 0, hr: 1, tech: 2, final: 3 };

/**
 * The round the classifier read from the whole email, -1 if it couldn't tell.
 * `checked` is false for emails classified before it was asked: only those
 * fall back to keywords. Keywords on the subject and ask were what kept
 * jumping rows ahead ("technical" in a recruiter's note → Tech).
 */
export function saidRound(ev: Pick<InterviewEvent, "round">): { k: number; checked: boolean } {
  return { k: ev.round ? SAID_ROUND[ev.round] ?? -1 : -1, checked: Boolean(ev.round) };
}

/**
 * The email names an earlier round than the row reached. That is believed
 * (and the later rounds cleared) only while everything after it came from
 * email guesses and is still open: never over a round passed, failed, or set
 * by hand or by the sheet.
 */
function mayGoBack(row: ScheduleRow, k: number, evAt: string, moving: boolean, ev: InterviewEvent): boolean {
  const x = row.rounds[k];
  if (x.state === "failed") return false;
  // That round's meeting already took place and this is no reschedule of it
  // (nor the same people again): the email is about a later round, misread
  // (Cision's second-round confirmation read as Intro).
  const w = meetingWith(ev.subject);
  const sameMeeting = Boolean(w && x.with && w === x.with);
  if (x.date && etMs(x.date, x.time) < Date.parse(evAt) && !moving && !sameMeeting) return false;
  for (let j = k + 1; j < 4; j++) {
    const x = row.rounds[j];
    if (x.state === "none" || x.state === "skipped") continue;
    if (x.source === "manual" || x.source === "sheet" || !ACTIVE.includes(x.state)) return false;
  }
  return true;
}

/* ---------- dates & times (everything ends up as ET wall time) ---------- */

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};
const TZ_OFFSET: Record<string, number> = { utc: 0, gmt: 0 };
/**
 * Hours a US zone sits from Eastern. Senders write "EST" all year to mean
 * "Eastern" (Practice Better's "12:30pm EST" is 12:30 in Outlook in October),
 * so every Eastern abbreviation means the Eastern clock on that date, and the
 * other zones are that clock shifted.
 */
const ZONE_FROM_ET: Record<string, number> = {
  et: 0, est: 0, edt: 0, ct: -1, cst: -1, cdt: -1, mt: -2, mst: -2, mdt: -2, pt: -3, pst: -3, pdt: -3,
};

const pad = (n: number) => String(n).padStart(2, "0");

/** A UTC instant → { date, time } on the ET clock. */
function toET(ms: number): { date: string; time: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date(ms)).map((p) => [p.type, p.value])
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/** UTC offset (hours) of ET on that calendar day. */
function etOffset(y: number, m: number, d: number): number {
  const probe = Date.UTC(y, m - 1, d, 12);
  const et = toET(probe);
  return Number(et.time.slice(0, 2)) - 12;
}

/** An ET wall-clock date and time → the UTC instant (daylight time handled per date). */
export function etMs(date: string, time: string): number {
  const [y, m, d] = date.split("-").map(Number);
  const [h, mi] = (time || "23:59").split(":").map(Number);
  return Date.UTC(y, m - 1, d, h - etOffset(y, m, d), mi);
}

/** The ET calendar date an email arrived on (its timestamp is UTC). */
export const etDate = (iso: string): string => toET(Date.parse(iso)).date;

function hour24(h: number, ap?: string): number {
  if (!ap) return h;
  const pm = ap.toLowerCase() === "pm";
  return (h % 12) + (pm ? 12 : 0);
}

/**
 * The year the model wrote is often wrong (2020, 2023 for an interview next
 * week), so the month/day/time are trusted and the year is the one that puts
 * the date nearest after the email arrived.
 */
function fixYear(m: number, d: number, receivedMs: number): number {
  const r = new Date(receivedMs);
  const y = r.getUTCFullYear();
  const candidate = Date.UTC(y, m - 1, d);
  return candidate < receivedMs - 45 * 86400000 ? y + 1 : y;
}

type When = { date: string; time: string; mins?: number; meet?: MeetingInfo };

/** `zone`: a key of TZ_OFFSET/ZONE_FROM_ET, or a fixed UTC offset in hours; absent = Eastern. */
function build(y: number, m: number, d: number, h: number, min: number, zone: string | number | null): When {
  let off: number;
  if (typeof zone === "number") off = zone;
  else if (zone && zone in TZ_OFFSET) off = TZ_OFFSET[zone];
  else off = etOffset(y, m, d) + (zone && zone in ZONE_FROM_ET ? ZONE_FROM_ET[zone] : 0);
  return toET(Date.UTC(y, m - 1, d, h - off, min));
}

/** Google/Outlook invite subjects: "… @ Mon Oct 5, 2026 12pm - 12:30pm (EDT)". */
const INVITE_RE = /@\s*(?:mon|tue|wed|thu|fri|sat|sun)\w*\s+([a-z]{3,9})\s+(\d{1,2}),?\s*(\d{4})?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:[^(]*\((\w{2,4})\))?/i;
/** The classifier's ISO-ish date: "2026-10-05T14:30:00-04:00", "2026-10-02 02:30 pm EDT", "2026-10-05 1:30pm (GMT-04:00)". */
const ISO_RE = /(\d{4})-(\d{2})-(\d{2})[T ]\s*(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?\s*(?:(Z|[+-]\d{2}:?\d{2})|\(?GMT([+-]\d{2}):?\d{2}\)?|\(?\b(EDT|EST|ET|CDT|CST|MDT|MST|PDT|PST|UTC)\b\)?)?/i;

/** "Canceled event: … @ Mon Oct 5 …" names the slot that is now gone. */
// Google also sends "Updated invitation: Canceled: …" (Burq: it read as a booking
// of the old slot and hid the new one).
export const CANCELLED_RE = /^\s*(?:(?:re|fwd?|updated invitation(?: with note)?):\s*)*(cancel+ed|declined)\b/i;

export function parseInvite(subject: string, receivedMs: number): When | null {
  if (CANCELLED_RE.test(subject)) return null;
  const m = INVITE_RE.exec(subject);
  if (!m) return null;
  const mon = MONTHS[m[1].slice(0, 3).toLowerCase()];
  if (!mon) return null;
  const day = Number(m[2]);
  const year = m[3] ? Number(m[3]) : fixYear(mon, day, receivedMs);
  return build(year, mon, day, hour24(Number(m[4]), m[6]), Number(m[5] ?? 0), m[7]?.toLowerCase() ?? null);
}

export function parseIsoish(s: string, receivedMs: number): When | null {
  const m = ISO_RE.exec(s);
  if (!m) return null;
  const mon = Number(m[2]);
  const day = Number(m[3]);
  if (mon < 1 || mon > 12 || day < 1 || day > 31) return null;
  let zone: string | number | null = null;
  if (m[7]) zone = m[7].toUpperCase() === "Z" ? 0 : Number(m[7].slice(0, 3));
  else if (m[8]) zone = Number(m[8]);
  else if (m[9]) zone = m[9].toLowerCase();
  return build(fixYear(mon, day, receivedMs), mon, day, hour24(Number(m[4]), m[6]), Number(m[5]), zone);
}

/** Wording that means a time is fixed, not just proposed. */
const BOOKED_RE = /invitation|invite|confirm(ed|ation)\b|is scheduled|has been scheduled|scheduled for|details for connecting|reminder|video interview|interview -|join (the|your)|attend/i;
const PROPOSED_RE = /availability|choose a time|pick a (slot|time)|propose|select a time|book a time|schedule a (call|meeting|time)|calendly|let me know/i;

/**
 * The interview time an email fixes, if any. An invite in the subject is
 * always a booked time. The classifier's date field counts only when the email
 * reads as a confirmation — otherwise it is often a reply-by date.
 */
export function extractWhen(
  ev: Pick<InterviewEvent, "subject" | "deadline" | "asked" | "received_at" | "meeting_date" | "meeting_time" | "meeting_minutes" | "meeting_info">
): When | null {
  const receivedMs = Date.parse(ev.received_at);
  // The bot read it from the email body, where most confirmations put it, and
  // only when the email states it as booked (meeting_time.py). A date months
  // out is a misread year (Twilio's "Oct 29" read as Jan 29 2027): not used.
  if (ev.meeting_date) {
    const at = etMs(ev.meeting_date, ev.meeting_time ?? "");
    if (at > receivedMs - 2 * 86400000 && at < receivedMs + 90 * 86400000)
      return {
        date: ev.meeting_date, time: ev.meeting_time ?? "",
        ...(ev.meeting_minutes ? { mins: ev.meeting_minutes } : {}),
        ...(ev.meeting_info ? { meet: ev.meeting_info } : {}),
      };
  }
  const inv = parseInvite(ev.subject, receivedMs);
  if (inv) return inv;
  const text = `${ev.subject} ${ev.asked}`;
  if (!ev.deadline || !BOOKED_RE.test(text) || (PROPOSED_RE.test(ev.asked) && !/attend|join/i.test(ev.asked))) return null;
  const w = parseIsoish(ev.deadline, receivedMs);
  if (!w) return null;
  // A meeting "booked" for before the email arrived, or months out, is a misread.
  const at = etMs(w.date, w.time);
  if (at < receivedMs - 86400000 || at > receivedMs + 90 * 86400000) return null;
  return w;
}

/* ---------- the sheet you kept by hand ---------- */

/** One row of the Google Sheet tab, columns as exported. */
export type SheetRow = [
  company: string, role: string, contact: string, status: string, applied: string,
  introD: string, introT: string, hrD: string, hrT: string, techD: string, techT: string,
  finalD: string, finalT: string, note: string,
];

/** "9/22" → "2026-09-22". With no year, the year that keeps the date from being far in the future. */
function sheetDate(s: string, todayIso: string): string {
  const m = /(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?/.exec(s || "");
  if (!m) return "";
  const mon = Number(m[1]);
  const day = Number(m[2]);
  if (mon < 1 || mon > 12 || day < 1 || day > 31) return "";
  const md = `${pad(mon)}-${pad(day)}`;
  if (m[3]) return `${m[3]}-${md}`;
  // The year that puts the date nearest today, but not more than 60 days ahead
  // ("1/5" pasted on Dec 20 is next January; "9/22" pasted in October is this year).
  const y = Number(todayIso.slice(0, 4));
  const today = Date.parse(todayIso);
  const best = [y - 1, y, y + 1]
    .map((yy) => ({ yy, t: Date.parse(`${yy}-${md}`) }))
    .filter((c) => Number.isFinite(c.t) && c.t <= today + 60 * 86400000)
    .sort((a, b) => Math.abs(a.t - today) - Math.abs(b.t - today))[0];
  return best ? `${best.yy}-${md}` : "";
}
function sheetTime(s: string): string {
  const m = /(\d{1,2})\s*:\s*(\d{2})/.exec(s || "");
  return m ? `${pad(Number(m[1]))}:${m[2]}` : "";
}

/**
 * A range pasted from Google Sheets: tab-separated, a cell holding a line
 * break or tab is quoted. Header rows are dropped. Some pastes lose the quotes
 * around a cell that ends in a line break ("Riya<riya@clio.com>⏎⇥Intro
 * Pending"): a record that stops after a few cells and is followed by one
 * starting with an empty cell is the same row continued.
 */
export function parseSheetTsv(tsv: string): SheetRow[] {
  const records: string[][] = [];
  let rec: string[] = [];
  let cell = "";
  let quoted = false;
  const text = tsv.replace(/\r\n?/g, "\n");
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === "\t") { rec.push(cell); cell = ""; }
    else if (c === "\n") { rec.push(cell); records.push(rec); rec = []; cell = ""; }
    else cell += c;
  }
  if (cell || rec.length) { rec.push(cell); records.push(rec); }

  const merged: string[][] = [];
  for (let i = 0; i < records.length; i++) {
    let r = records[i];
    while (r.filter((x) => x.trim()).length > 0 && r.length <= 3 && records[i + 1] && records[i + 1][0] === "") {
      r = r.concat(records[i + 1].slice(1));
      i++;
    }
    merged.push(r);
  }
  return merged
    .filter((r) => r[0]?.trim() && !/^company$/i.test(r[0].trim()))
    .map((r) => {
      const cells = r.map((x) => x.trim());
      const note = cells.slice(13).filter(Boolean).join(" · ");
      const row = Array.from({ length: 13 }, (_, k) => cells[k] ?? "");
      return [...row, note] as SheetRow;
    });
}

const CLOSE_NOTE = /\((not remote|low budget|job ended|[^)]*low budget[^)]*)\)/i;

export function rowsFromSheet(person: string, sheet: SheetRow[], todayIso: string): ScheduleRow[] {
  const seen = new Set<string>();
  const out: ScheduleRow[] = [];
  for (const r of sheet) {
    const [company, role, contact, statusRaw, appliedRaw] = r;
    if (!company.trim()) continue;
    const dupKey = `${normCompany(company)}|${role.trim().toLowerCase()}`;
    if (seen.has(dupKey)) continue; // the sheet lists some rows twice
    seen.add(dupKey);

    const pairs: [string, string][] = [[r[5], r[6]], [r[7], r[8]], [r[9], r[10]], [r[11], r[12]]];
    const rounds: Round[] = pairs.map(([d, t]) => {
      const date = sheetDate(d, todayIso);
      return { state: date ? "done" : "none", date, time: date ? sheetTime(t) : "", source: date ? "sheet" : "" };
    });
    const notes: string[] = [];
    let closed: string | null = null;
    // Free text that landed in a date column ("(Not Remote)", "Hybrid(Negotiable)").
    for (const [d] of pairs) if (d && !sheetDate(d, todayIso)) notes.push(d.trim());
    if (r[13]) notes.push(r[13].trim());
    for (const n of notes) {
      const c = CLOSE_NOTE.exec(n);
      if (c) closed = c[1].toLowerCase().includes("budget") ? "Low budget" : c[1][0].toUpperCase() + c[1].slice(1).toLowerCase();
    }

    // "HR Pending" in the sheet means: HR happened, waiting to hear back.
    const st = /(intro|hr|technical|tech|final)\s+(pending|scheduled|passed)/i.exec(statusRaw);
    if (st) {
      const k = { intro: 0, hr: 1, technical: 2, tech: 2, final: 3 }[st[1].toLowerCase() as "intro"]!;
      const what = st[2].toLowerCase();
      for (let j = 0; j < k; j++) if (rounds[j].state === "none") rounds[j] = { state: "skipped", date: "", time: "", source: "sheet" };
      const cur = rounds[k];
      if (what === "passed") {
        cur.state = "done";
        cur.source = "sheet";
        if (k < 3 && rounds[k + 1].state === "none") rounds[k + 1] = { state: "pending", date: "", time: "", source: "inferred" };
      } else if (cur.date) {
        cur.state = what === "scheduled" && cur.date >= todayIso ? "sched" : "wait";
      } else {
        cur.state = "pending";
        cur.source = "sheet";
      }
      // Rounds after the current one can't have happened yet.
      for (let j = k + 1; j < 4; j++) if (rounds[j].state === "done" && what !== "passed") rounds[j].state = "sched";
    }
    const allDates = [sheetDate(appliedRaw, todayIso), ...rounds.map((x) => x.date)].filter(Boolean).sort();
    out.push({
      id: `sheet:${person}:${dupKey}`,
      person,
      company: company.trim(),
      role: role.trim(),
      contact: contact.trim(),
      applied: sheetDate(appliedRaw, todayIso),
      application_id: null,
      rounds,
      offer: false,
      closed,
      note: notes.filter((n) => !CLOSE_NOTE.test(n)).join(" · "),
      last_activity: allDates[allDates.length - 1] ?? "",
      email_ids: [],
      from_sheet: true,
      // Emails after the import day are always news, even before a future date the sheet lists.
      sheet_until: [allDates[allDates.length - 1] ?? "", todayIso].sort()[0],
    });
  }
  return out;
}

/* ---------- emails → rows ---------- */

export type BuildInput = {
  events: InterviewEvent[];
  apps: ApplicationLogEntry[];
  /** Rows imported from the sheet, possibly already fixed by hand. */
  base: ScheduleRow[];
  /** Person label for an email (from its recipient profiles). */
  personOf: (ev: InterviewEvent) => string;
  overrides: Map<string, ScheduleOverride>;
  nowMs: number;
  /** Today on the ET calendar, YYYY-MM-DD. */
  todayIso: string;
};

export type BuildResult = { rows: ScheduleRow[]; unplaced: InterviewEvent[] };

const SENIOR_WORDS: Record<string, string> = { sr: "senior", senior: "senior", staff: "staff", principal: "principal", lead: "lead", jr: "junior", junior: "junior" };
/**
 * A rejection names the posting it closes, so it needs more than "no word clashes":
 * EverCommerce's "Staff Engineer" rejection failed Hansal's Senior Platform phone
 * screen, and Handshake's "Project Boson" one his Project Hedgehog row. Different
 * seniority, or different words once "project" is set aside, is another posting.
 */
function otherPosting(a: string, b: string): boolean {
  const level = (s: string) => new Set(s.toLowerCase().split(/[^a-z]+/).map((w) => SENIOR_WORDS[w]).filter(Boolean));
  const x = level(a);
  const y = level(b);
  if (x.size && y.size && ![...x].some((w) => y.has(w))) return true;
  const plain = (s: string) => s.replace(/\b(project|participant)s?\b/gi, " ");
  return /\bproject\b/i.test(a + " " + b) && rolesConflict(plain(a), plain(b));
}

function findRow(rows: ScheduleRow[], person: string, ev: InterviewEvent, senderOf: (id: string) => string): ScheduleRow | undefined {
  // A job title the email never states is the classifier's guess: a bare
  // calendar invite from Bill Lai ("Rajeev Kumar and Bill Lai") got "Senior
  // Platform Engineer" and split Burq's Full-Stack interview onto a second row.
  // So a guessed title doesn't keep an email off a row the same person has
  // already written on. Rejections keep their title: it's read from the body.
  const guessed = ev.verdict !== "REJECTION" && Boolean(ev.role) && rolesConflict(ev.role, `${ev.subject} ${ev.asked}`);
  const from = (ev.sender_addr || "").toLowerCase();
  const sameSender = (r: ScheduleRow) => Boolean(from) && r.email_ids.some((id) => senderOf(id) === from);
  const conflicts = (r: ScheduleRow) =>
    Boolean(ev.role && r.role && (rolesConflict(ev.role, r.role) || (ev.verdict === "REJECTION" && otherPosting(ev.role, r.role)))) && !(guessed && sameSender(r));
  const cands = rows.filter(
    (r) => r.person === person && !(r.since && ev.received_at < r.since) && sameCompany(r.company, ev.company) && !conflicts(r)
  );
  if (cands.length <= 1) return cands[0];
  return cands
    .map((r) => ({ r, s: roleOverlap(ev.role, r.role) }))
    .sort((a, b) => b.s - a.s || b.r.last_activity.localeCompare(a.r.last_activity))[0].r;
}

/** The same job: titles equal once case, punctuation and "Sr" are evened out, or one side doesn't say. */
const normRole = (r: string) => r.toLowerCase().replace(/\bsr\.?\b/g, "senior").replace(/\bjr\.?\b/g, "junior").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const sameRole = (a: string, b: string) => !normRole(a) || !normRole(b) || normRole(a) === normRole(b);

/** Booked times seen for a round a person set to "Waiting on them" (see setRound). */
const held = new WeakMap<Round, { date: string; time: string; firm: boolean }>();
/** The round the classifier named for the email being applied (-1: none). `firm` above = the time came from an email labelled with that very round, not a guess. */
let applyingSaid = -1;

/**
 * A round set to "Waiting on them" by hand after its meeting took place is
 * awaiting a result: give it back the meeting's date and time (Marqeta,
 * Arista, Vantage… lost their Oct 19–20 interviews this way).
 */
function restoreHeldTimes(row: ScheduleRow): void {
  for (let k = 0; k < 4; k++) {
    const x = row.rounds[k];
    const h = held.get(x);
    // Not when another round holds that same meeting: the email was this round's only by a guess (Verto's Oct 20 tech interview).
    // Nor when it would sit before an earlier round's date (Liberty Mutual: HR "Oct 2" under an Oct 12 intro).
    const elsewhere = row.rounds.some((y, j) => (j !== k && y.date === h?.date && y.time === h?.time) || (j < k && y.date && h && y.date > h.date));
    if (h && !elsewhere && x.source === "manual" && x.state === "pending" && x.at && etMs(h.date, h.time) < Date.parse(x.at)) {
      row.rounds[k] = { ...x, state: "wait", date: h.date, time: h.time };
    }
  }
}

/** A hand edit wins over emails that arrived before it, not over newer ones. */
const lockedFor = (x: Round, evAt: string) => x.source === "manual" && evAt <= (x.at ?? "");

function setRound(row: ScheduleRow, k: number, next: Partial<Round>, evAt: string): void {
  const cur = row.rounds[k];
  if (lockedFor(cur, evAt)) {
    // "Waiting on them" picked by hand drops the meeting's time. Remember the
    // last booking the emails before that edit gave this round (a cancel or a
    // reschedule ask forgets it), so a meeting that was over by then still
    // shows as "awaiting result" with its date (see restoreHeldTimes).
    if (cur.source === "manual" && cur.state === "pending") {
      if ((next.state === "sched" || next.state === "wait") && next.date) {
        const prev = held.get(cur);
        const same = prev && prev.date === next.date && prev.time === (next.time ?? "");
        held.set(cur, { date: next.date, time: next.time ?? "", firm: applyingSaid === k || Boolean(same && prev.firm) });
      }
      else if (next.state === "ask" || next.state === "none" || next.state === "pending") held.delete(cur);
    }
    // The hand edit keeps its state, but an email about that very meeting still
    // fills in how long it runs and how to join it.
    if (next.date && cur.date === next.date && cur.time === (next.time ?? "") && (next.mins || next.meet)) {
      // In place: `held` is keyed by this round object.
      Object.assign(cur, next.mins ? { mins: next.mins } : {}, next.meet ? { meet: next.meet } : {});
    }
    return;
  }
  row.rounds[k] = { ...cur, ...next, source: "email", at: evAt };
}

/**
 * Rounds before k, once round k is reached. Rounds that never started are
 * skipped. A round that did start is marked Passed only with `pass`: when
 * the next round actually got a booked time, or an email said so outright
 * (next round, offer). Otherwise it stays as it is — "awaiting result" once
 * its time is over — until a person clicks Pass or Fail.
 */
function settleBefore(row: ScheduleRow, k: number, evAt: string, pass: boolean): void {
  for (let j = 0; j < k; j++) {
    const x = row.rounds[j];
    if (lockedFor(x, evAt)) continue;
    // A meeting still ahead hasn't been passed, whatever got booked after it.
    // "wait" counts too: it only means the time is past as of TODAY, but at the
    // moment this email arrived the meeting may still have been ahead (Practice
    // Better: Oct 22 prep email, Oct 23 tech interview).
    if ((x.state === "sched" || x.state === "wait") && x.date && etMs(x.date, x.time) > Date.parse(evAt)) continue;
    if (ACTIVE.includes(x.state) && !x.date) {
      // Never booked, and a later round is underway: it simply didn't happen.
      row.rounds[j] = { ...x, state: "skipped", source: x.source === "manual" ? "email" : x.source || "inferred", at: evAt };
    } else if (ACTIVE.includes(x.state)) {
      // It took place: passed only on proof (see above), else it awaits a result.
      if (pass) row.rounds[j] = { ...x, state: "done", source: x.source === "manual" ? "email" : x.source || "inferred", at: evAt };
    } else if (x.state === "none" && pass) {
      // Never mentioned: skipped only once a later round is really under way
      // (booked or passed). An email merely asking to book Tech leaves Intro
      // and HR blank rather than claiming they were skipped (Genius AI).
      row.rounds[j] = { state: "skipped", date: "", time: "", source: "inferred", at: evAt };
    }
  }
}

/**
 * Subject wording that moves a meeting rather than booking a new one. The
 * subject only: the classifier's "asked" says "attend or reschedule if
 * needed" on brand-new bookings too.
 */
const RESCHEDULE_RE = /re-?schedul|\bmoved\b|new time|missed|sorry|apolog|updated invitation|push(ed)? (back|out)|postpone/i;

const highest = (row: ScheduleRow, states: RoundState[]) => {
  for (let k = 3; k >= 0; k--) if (states.includes(row.rounds[k].state)) return k;
  return -1;
};

/**
 * The sheet already reflects emails up to its last day, except ones that came
 * after the meeting it lists for that day: "missed you, let's reschedule" an
 * hour later is news the sheet can't have (CircleCI's Oct 5 call, moved to Oct 9).
 */
function sheetCovers(row: ScheduleRow, evAt: string, day: string): boolean {
  if (day !== row.sheet_until) return day < row.sheet_until;
  const cut = sheetCut.get(row);
  return !(cut !== undefined && Date.parse(evAt) > cut);
}
/** When the sheet's meeting on its last day started, read once from the rows as imported (emails change them later). */
const sheetCut = new WeakMap<ScheduleRow, number>();
function noteSheetCut(row: ScheduleRow): void {
  const last = row.rounds.find((x) => x.source === "sheet" && x.date === row.sheet_until && x.time);
  if (row.from_sheet && last) sheetCut.set(row, etMs(last.date, last.time));
}

/** Apply one email and record what it changed (for "New" on the page). */
function applyAndRecord(row: ScheduleRow, ev: InterviewEvent, nowMs: number, ov: ScheduleOverride | undefined, created: boolean): void {
  const before = row.rounds.map((x) => ({ ...x }));
  const offerBefore = row.offer;
  const taskBefore = row.task;
  applyEvent(row, ev, nowMs, ov);
  const changes = (row.changes ??= []);
  const at = ev.received_at;
  if (created) return void changes.push({ at, what: "new" });
  if (!offerBefore && row.offer) return void changes.push({ at, what: "offer" });
  if (ev.verdict === "REJECTION" && row.rounds.some((x, k) => x.state === "failed" && before[k].state !== "failed")) {
    return void changes.push({ at, what: "rejected" });
  }
  for (let k = 0; k < 4; k++) {
    const a = before[k];
    const b = row.rounds[k];
    if (a.state === b.state && a.date === b.date && a.time === b.time) continue;
    if (b.date && a.date && (a.date !== b.date || a.time !== b.time)) return void changes.push({ at, what: "time", round: k });
    if ((b.date && !a.date) || (b.state === "sched" && a.state !== "sched")) return void changes.push({ at, what: "booked", round: k });
    if (a.state === "sched" && (b.state === "pending" || b.state === "ask")) return void changes.push({ at, what: "cancelled", round: k });
    if (b.state === "ask") return void changes.push({ at, what: "ask", round: k });
    if (b.state === "pending" && a.state === "none") return void changes.push({ at, what: "advanced", round: k });
  }
  if (row.task && row.task !== taskBefore) return void changes.push({ at, what: "assessment" });
  changes.push({ at, what: "email" });
}

function applyEvent(row: ScheduleRow, ev: InterviewEvent, nowMs: number, ov: ScheduleOverride | undefined): void {
  const evAt = ev.received_at;
  applyingSaid = saidRound(ev).k;
  const day = etDate(evAt);
  row.email_ids.push(ev.id);
  if (day > row.last_activity) row.last_activity = day;
  // The sheet already reflects what happened up to the day it was imported.
  if (row.from_sheet && sheetCovers(row, evAt, day)) {
    // Except who a sheet round's meeting was with, which the sheet doesn't say:
    // a later invite with the same people is then that meeting moved, not the
    // next round (Lutra: the Oct 8 intro with Brandi, rebooked four times).
    const w = meetingWith(ev.subject);
    const when = w && ev.verdict === "ACTION" ? extractWhen(ev) : null;
    if (when) for (const x of row.rounds) if (x.date === when.date && (!x.time || x.time === when.time) && !x.with) x.with = w;
    return;
  }

  if (ev.verdict === "REJECTION") {
    // The candidate pulled out (Rajeev took another offer; SOVRA, Forma.ai, Beacon
    // and Velora replied to his note): the row closes, no round failed.
    if (ev.kind === "WITHDRAWN") {
      row.closed = WITHDREW;
      row.withdrew_at = evAt;
      row.task = null;
      return;
    }
    // After an offer, "rejection" mail is onboarding text tripping the
    // rejection filter ("Preparing for your first day…"), not a rejection.
    if (row.offer) return;
    const k = Math.max(0, highest(row, REACHED));
    setRound(row, k, { state: "failed" }, evAt);
    row.task = null;
    return;
  }
  if (ev.verdict !== "ACTION") return;

  if (ev.kind === "OFFER") {
    // An offer a person took back by hand stays taken back for older mail.
    if (ov?.offer === false && evAt <= ov.updated_at) return;
    row.offer = true;
    row.task = null;
    // An offer says outright that the rounds before it were passed.
    settleBefore(row, highest(row, REACHED) + 1, evAt, true);
    return;
  }
  if (ev.kind === "NEXT_ROUND" && !extractWhen(ev)) {
    const k = highest(row, REACHED);
    // A "next round" email sent BEFORE the booked round has even happened is
    // prep for that round ("Recruiter tips for your next interview"), not news
    // that it was passed — so it must not tick that round or open the next one.
    const kr = k >= 0 ? row.rounds[k] : null;
    if (kr && (kr.state === "sched" || kr.state === "wait") && kr.date && etMs(kr.date, kr.time) > Date.parse(evAt)) return;
    row.task = null;
    // The step it moves you to: as the email names it ("next, a technical
    // interview" skips HR), else the one after the last reached.
    const said = saidRound(ev).k;
    const t = said >= 0 ? said : k + 1;
    const ask = !ev.handled && asksToBook(ev.asked);
    if (t > k && t <= 3) {
      // "You're through to the next round" says outright the last one was passed.
      settleBefore(row, t, evAt, true);
      if (row.rounds[t].state === "none" || row.rounds[t].state === "skipped") setRound(row, t, { state: ask ? "ask" : "pending", date: "", time: "" }, evAt);
    } else if (t === k && ask && row.rounds[t].state === "pending") {
      // About the round you're already waiting on, now asking you to book it.
      setRound(row, t, { state: "ask", date: "", time: "" }, evAt);
    }
    return;
  }
  // An assessment or take-home is a to-do on the row, not an interview round
  // (micro1's "AI interview" used to land as the Final round). Marking its
  // email Done closes it; so does the process moving on.
  // Only a calendar invite makes it a meeting: a time in the text is the
  // deadline (Softtek's "AI Interview" due 11:59 PM PT showed as a 2:59 AM interview).
  if (ev.kind === "ASSESSMENT" && !parseInvite(ev.subject, Date.parse(evAt))) {
    // Reminders repeat the same test: marking any of them done closes it, a newer open one reopens it.
    const due = ev.meeting_date || (ev.deadline ?? "").slice(0, 10);
    row.task = ev.handled ? null : { kind: "assessment", asked: ev.asked, at: evAt, email_id: ev.id, due: /^\d{4}-\d{2}-\d{2}$/.test(due) ? due : undefined };
    return;
  }
  if (!ROW_KINDS.has(ev.kind ?? "")) return;

  const active = highest(row, ACTIVE);
  // A cancelled invite: the slot is gone, the round needs a new time.
  if (CANCELLED_RE.test(ev.subject)) {
    // Only the slot it names: a cancel of the old time that lands after the new invite
    // must not wipe the new booking (DualEntry moved Nov 3 to Nov 6 in two emails).
    const a = active >= 0 ? row.rounds[active] : null;
    const other = Boolean(a?.date && ev.meeting_date && (a.date !== ev.meeting_date || (ev.meeting_time && a.time && a.time !== ev.meeting_time)));
    // A cancel sent before the meeting would have ended counts too: it didn't take
    // place (Deel cancelled the 8:00–9:00 Tech at 8:37).
    const before = a?.state === "wait" && a.date && Date.parse(evAt) < etMs(a.date, a.time) + (a.mins || 60) * 60_000;
    if (a && (a.state === "sched" || before) && !other) setRound(row, active, { state: "ask", date: "", time: "", why: "reschedule" }, evAt);
    return;
  }

  const when = extractWhen(ev);
  // Latest email wins: a new time booked after the withdrawal reopens the row. Not the
  // withdrawal reply itself, whose quoted invite can carry the old time (same Slack message).
  if (when && row.closed === WITHDREW && row.withdrew_at && evAt > row.withdrew_at && !CANCELLED_RE.test(ev.subject)) {
    row.closed = null;
    row.withdrew_at = undefined;
  }
  // Asked to book (or rebook) a time, and not yet marked done in the inbox.
  const asks = !when && !ev.handled && asksToBook(ev.asked);
  const confirm = asks && CONFIRM_RE.test(ev.asked);
  const missed = !when && MISSED_RE.test(ev.subject);
  const bookedNoTime = !when && !missed && !asksToBook(ev.asked) && saysBooked(ev);
  const reached = highest(row, REACHED);
  const moving = ev.kind === "RESCHEDULE" || RESCHEDULE_RE.test(ev.subject);
  const said = saidRound(ev);
  let saidK = said.k;
  const am = active >= 0 ? row.rounds[active] : null;
  // No meeting yet: nothing booked, held or decided, at most an ask to pick a time.
  // Rounds set by hand don't count as "nothing yet" (Verto: the held intro's date
  // cleared by hand; its Tech booking is still Tech).
  const noMeetingYet = !row.rounds.some((x) => x.date || x.source === "manual" || ["sched", "wait", "done", "failed"].includes(x.state));
  if (saidK > 0 && (reached < 0 || noMeetingYet) && detectRound(roundText(ev), ev.kind) !== saidK) {
    // The first meeting of a process is the intro unless the email says
    // otherwise in so many words (Tempo's 15-minute screen was read as HR;
    // DualEntry's booking for the pre-screen it asked to schedule, as Tech).
    saidK = 0;
  } else if (saidK > active && active >= 0 && bookedNoTime && am?.date && etMs(am.date, am.time) <= Date.parse(evAt) && Date.parse(evAt) - etMs(am.date, am.time) < 3 * 3600_000) {
    // No new time, sent while the booked meeting is under way ("Follow up!
    // Join the interview" four minutes in): it's about that meeting.
    saidK = active;
  } else if (when && saidK > active && active >= 0 && (am?.state === "sched" || am?.state === "wait") && am.date && etMs(am.date, am.time) > Date.parse(evAt) && detectRound(roundText(ev), ev.kind) !== saidK) {
    // A new time while this round's meeting is still ahead, labelled a later round
    // the email never names: the same meeting moved (DualEntry's pre-screen,
    // Nov 3 to Nov 6, its confirmation read as Tech).
    saidK = active;
  }
  // The exact time a round already holds is that round's meeting, whatever
  // the label says (ACV's updated invite for the Oct 19 intro read as Tech).
  const sameSlot = when
    ? row.rounds.findIndex((x) => {
        const h = held.get(x);
        return (x.date === when.date && x.time === when.time) || (h?.firm && h.date === when.date && h.time === when.time);
      })
    : -1;
  if (sameSlot >= 0) saidK = sameSlot;
  let k: number;
  // Going back needs the email to book or move something: a plain "send your
  // availability" reminder labelled Intro doesn't undo Tech (Genius AI).
  if (saidK >= 0 && saidK < reached && sameSlot < 0 && !when && !moving) saidK = -1;
  if (saidK >= 0 && saidK < reached && !mayGoBack(row, saidK, evAt, moving, ev)) {
    // An earlier round than the row reached, and what's ahead is real (or that
    // round already took place): don't trust the label, place it as before.
    saidK = -1;
  }
  if (saidK >= 0) {
    // The classifier named the round from the whole email: that's the round,
    // a reschedule included (it names the meeting being moved).
    k = saidK;
    if (k < reached) {
      // An earlier round than the row reached: the row ran ahead on a guess
      // (a rebooked intro read as the next round). Put it back.
      for (let j = k + 1; j < 4; j++) if (row.rounds[j].state !== "none") setRound(row, j, { state: "none", date: "", time: "", why: undefined, with: undefined, mins: undefined, meet: undefined }, evAt);
    }
  } else {
    // Only the subject and the ask: the classifier's free-text "reason" mentions
    // "recruiter" or "on-site" in passing and would drag emails to the wrong round.
    // Emails the classifier already read for the round and found no answer
    // don't get a second, weaker guess from keywords.
    k = said.checked ? -1 : detectRound(roundText(ev), ev.kind);
    if (moving && active >= 0) k = active; // a new time for the same round
    else if (k >= 0 && k < reached) k = -1; // keywords may move forward, never back over rounds already reached
  }
  if (k < 0) {
    const done = highest(row, ["done", "skipped"]);
    const a = active >= 0 ? row.rounds[active] : null;
    if (active >= 0 && a) {
      // A newer booking while one is still ahead is a reschedule: it replaces
      // that round's time (Lutra Oct 26 -> Oct 23, Altus Wed -> Fri). Only a
      // NEW booked time arriving after the meeting already happened is the
      // next round. A follow-up with no new time ("thanks, we'll be in
      // touch") leaves everything as it is.
      const happened = a.date && a.state !== "pending" && a.state !== "ask" && etMs(a.date, a.time) < Date.parse(evAt);
      const differs = when && (when.date !== a.date || when.time !== a.time);
      // Same people as the round's booked meeting: that meeting moved, it is not the next round.
      const w = meetingWith(ev.subject);
      const sameMeeting = Boolean(w && a.with && w === a.with);
      k = happened && differs && !moving && !sameMeeting && active < 3 ? active + 1 : active;
    } else {
      k = Math.min(3, done + 1);
    }
  }
  // A round someone marked skipped by hand isn't where a booking goes: it
  // belongs to the round after it (Practice Better: HR skipped, so Tech).
  while (k < 3 && lockedFor(row.rounds[k], evAt) && row.rounds[k].state === "skipped") k++;
  // Earlier rounds count as passed only once this round has a booked time.
  settleBefore(row, k, evAt, Boolean(when));
  const cur = row.rounds[k];
  if (when) {
    const w = meetingWith(ev.subject);
    // A reminder for the same slot often says less than the invite did: keep what's known.
    const same = cur.date === when.date && cur.time === when.time;
    const meet = when.meet ? { ...when.meet, ...(ev.permalink ? { permalink: ev.permalink } : {}) } : same ? cur.meet : undefined;
    setRound(row, k, {
      state: etMs(when.date, when.time) < nowMs ? "wait" : "sched", date: when.date, time: when.time, why: undefined,
      mins: when.mins ?? (same ? cur.mins : undefined), meet, ...(w ? { with: w } : {}),
    }, evAt);
    row.task = null; // a booked interview means the process moved past any test
  } else if (missed && (cur.state === "sched" || cur.state === "wait")) {
    // "Missed our call? Let's reschedule": the slot is gone, pick a new one.
    setRound(row, k, { state: "ask", date: "", time: "", why: "reschedule" }, evAt);
  } else if (bookedNoTime) {
    // Booked, time not in the text. A booking already holding a time keeps it.
    if (cur.state === "none" || cur.state === "skipped" || cur.state === "pending" || cur.state === "ask") {
      setRound(row, k, { state: "sched", date: "", time: "", why: undefined }, evAt);
      row.task = null;
    }
  } else if (confirm && (cur.state === "sched" || cur.state === "wait")) {
    // "Confirm the new time works": a booked round stays booked.
  } else if (asks && moving && (cur.state === "sched" || cur.state === "wait") && cur.date && etMs(cur.date, cur.time) > Date.parse(evAt) && KEEP_OR_MOVE_RE.test(ev.asked)) {
    // "Can you still make it, or reschedule?" about a meeting still ahead: it stays booked,
    // also once its time has passed (Deel: the 8:00 Tech dropped the moment it began).
  } else if (asks && moving && (cur.state === "sched" || cur.state === "wait")) {
    // They asked to move a booked meeting: the old time is gone until a new one is picked.
    setRound(row, k, { state: "ask", date: "", time: "", why: "reschedule" }, evAt);
  } else if (asks && (cur.state === "none" || cur.state === "skipped" || cur.state === "pending" || cur.state === "ask")) {
    // A newer ask replaces an older one; a rescheduling stays one until booked.
    setRound(row, k, { state: "ask", date: "", time: "", why: confirm ? "confirm" : cur.state === "ask" && cur.why === "reschedule" ? "reschedule" : undefined }, evAt);
  } else if (cur.state === "none" || cur.state === "skipped") {
    setRound(row, k, { state: "pending", date: "", time: "" }, evAt);
  } else if (cur.state === "ask" && ev.handled && asksToBook(ev.asked)) {
    // The ask was marked done in the inbox: booked outside, waiting on their confirmation.
    setRound(row, k, { state: "pending", date: "", time: "", why: undefined }, evAt);
  } else if (cur.state === "ask" && /^\s*wait\b/i.test(ev.asked)) {
    // "Wait for new scheduling details": the times went over, the next move is theirs (OpsLevel).
    setRound(row, k, { state: "pending", date: "", time: "", why: undefined }, evAt);
  }
}

/** Hand changes go in before any email, so applyEvent knows what each one protects. */
function lockRounds(row: ScheduleRow, ov: ScheduleOverride | undefined): ScheduleRow {
  if (!ov) return row;
  for (const [k, r] of Object.entries(ov.rounds ?? {})) {
    const i = Number(k);
    if (i >= 0 && i < 4) row.rounds[i] = { ...r, source: "manual", at: r.at ?? ov.updated_at };
  }
  // Before the emails, so a hand-set offer also mutes the rejection filter.
  if (ov.offer !== undefined) row.offer = ov.offer;
  return row;
}

/** Mail hosts and ATS senders say nothing about which company an email is from. */
const SHARED_DOMAINS = /(^|\.)(gmail|googlemail|outlook|hotmail|live|yahoo|icloud|proton|lever|greenhouse|ashbyhq|workday|myworkday|smartrecruiters|applytojob|icims|jobvite|breezy|bamboohr|recruitee|teamtailor|workable|calendly|cal|goodtime|modernloop|zoom|google|microsoft|linkedin|indeed|paradox|gem|guide)\.[a-z.]+$/i;

/** A booking service's own address (hello@cal.com, no-reply@greenhouse.io) sends for many companies. */
const GENERIC_SENDER = /^(hello|hi|info|no-?reply|donotreply|do-not-reply|notifications?|notify|calendar|schedul\w*|team|support|mailer)@/i;

/**
 * An email the classifier named no company for ("Appointment booked: 15 min
 * with Jessie (Rajeev Kumar) @ …") borrows one from earlier mail: the same
 * sender, then the same company domain, then a company already on that
 * person's schedule whose name appears in the subject.
 */
function inferCompanies(events: InterviewEvent[], personOf: (ev: InterviewEvent) => string, base: ScheduleRow[]): InterviewEvent[] {
  const bySender = new Map<string, string>();
  const byDomain = new Map<string, string>();
  // The booking a cancel names: same person, same slot (Deel's "Canceled: Technical
  // Interview - Hansal Maniar…" from hello@cal.com, which also books for FLO).
  const bySlot = new Map<string, string>();
  const slot = (e: InterviewEvent) => (e.meeting_date ? `${personOf(e)}|${e.meeting_date}|${e.meeting_time ?? ""}` : "");
  for (const e of events) {
    if (!normCompany(e.company) || e.verdict === "REJECTION") continue;
    const addr = (e.sender_addr || "").toLowerCase();
    if (addr && !GENERIC_SENDER.test(addr)) bySender.set(addr, e.company);
    if (slot(e)) bySlot.set(slot(e), e.company);
    const dom = addr.split("@")[1] ?? "";
    if (dom && !SHARED_DOMAINS.test(dom)) byDomain.set(dom, e.company);
  }
  const companiesOf = new Map<string, Set<string>>();
  for (const e of events) if (normCompany(e.company)) {
    const p = personOf(e);
    companiesOf.set(p, (companiesOf.get(p) ?? new Set()).add(e.company));
  }
  for (const r of base) companiesOf.set(r.person, (companiesOf.get(r.person) ?? new Set()).add(r.company));
  return events.map((e) => {
    if (normCompany(e.company)) return e;
    const addr = (e.sender_addr || "").toLowerCase();
    const dom = addr.split("@")[1] ?? "";
    let company = (CANCELLED_RE.test(e.subject) ? bySlot.get(slot(e)) : undefined) ?? bySender.get(addr) ?? (dom && !SHARED_DOMAINS.test(dom) ? byDomain.get(dom) : undefined);
    if (!company) {
      const subject = ` ${normCompany(e.subject)} `;
      company = [...(companiesOf.get(personOf(e)) ?? [])]
        .filter((c) => normCompany(c).length >= 4 && subject.includes(` ${normCompany(c)} `))
        .sort((a, b) => normCompany(b).length - normCompany(a).length)[0];
    }
    return company ? { ...e, company } : e;
  });
}

export function buildSchedule(input: BuildInput): BuildResult {
  const receivedAt = new Map(input.events.map((e) => [e.id, e.received_at]));
  const senders = new Map(input.events.map((e) => [e.id, (e.sender_addr || "").toLowerCase()]));
  const senderOf = (id: string) => senders.get(id) ?? "";
  const rows: ScheduleRow[] = input.base.map((r) =>
    // Emails are replayed below, so a stored row starts with none of their effects.
    lockRounds({
      ...r, rounds: r.rounds.map((x) => ({ ...x })), email_ids: [...r.email_ids], changes: [], task: null,
      since: r.id.startsWith("mail:") ? receivedAt.get(r.id.slice(5)) : undefined,
    }, input.overrides.get(r.id))
  );
  for (const r of rows) noteSheetCut(r);
  const appsById = new Map(input.apps.map((a) => [a.id, a]));
  const unplaced: InterviewEvent[] = [];
  const ordered = inferCompanies(input.events, input.personOf, input.base)
    .filter((e) => e.match_status !== "ignored")
    .map(screeningAsRow)
    .sort((a, b) => a.received_at.localeCompare(b.received_at));

  for (const ev of ordered) {
    const person = input.personOf(ev);
    const startsRow = ev.verdict === "ACTION" && ROW_KINDS.has(ev.kind ?? "");
    if (!normCompany(ev.company)) {
      if (startsRow) unplaced.push(ev);
      continue;
    }
    let row = findRow(rows, person, ev, senderOf);
    // Rejected by email, then a fresh invite. The same role: the "rejection"
    // was wrong or they came back (Talan's "following up" read as a rejection,
    // then an offer to reschedule), so the row reopens. Another role: a new
    // process (Deel's newly opened Sr Backend role after the Oct 7 rejection).
    // A rejection set by hand or in your sheet stands.
    if (row && startsRow) {
      const rejected = row.rounds.filter((x) => x.state === "failed" && (x.at ?? "") < ev.received_at);
      if (rejected.length) {
        if (rejected.some((x) => x.source === "manual" || x.source === "sheet") || !sameRole(row.role, ev.role)) row = undefined;
        else row.rounds = row.rounds.map((x) => (rejected.includes(x) ? { ...x, state: x.date ? "wait" : "pending" } : x));
      }
    }
    let created = false;
    if (!row) {
      if (!startsRow) continue;
      const app = ev.application_id && ["auto_matched", "confirmed"].includes(ev.match_status) ? appsById.get(ev.application_id) : undefined;
      row = {
        id: `mail:${ev.id}`,
        person,
        company: ev.company,
        role: ev.role,
        contact: ev.sender,
        applied: app ? app.created_at.slice(0, 10) : "",
        application_id: app?.id ?? null,
        rounds: ROUNDS.map(() => ({ state: "none" as RoundState, date: "", time: "", source: "" as RoundSource })),
        offer: false,
        closed: null,
        note: "",
        last_activity: etDate(ev.received_at),
        email_ids: [],
        from_sheet: false,
        sheet_until: "",
      };
      lockRounds(row, input.overrides.get(row.id));
      rows.push(row);
      created = true;
    }
    if (!row.application_id && ev.application_id && ["auto_matched", "confirmed"].includes(ev.match_status)) {
      const app = appsById.get(ev.application_id);
      if (app) {
        row.application_id = app.id;
        if (!row.applied) row.applied = app.created_at.slice(0, 10);
      }
    }
    if (!row.role && ev.role) row.role = ev.role;
    applyAndRecord(row, ev, input.nowMs, input.overrides.get(row.id), created);
  }

  const quietSince = new Date(Date.parse(input.todayIso) - NO_RESPONSE_DAYS * 86400000).toISOString().slice(0, 10);
  for (const row of rows) {
    const ov = input.overrides.get(row.id);
    if (ov?.note !== undefined) row.note = ov.note;
    if (ov && ov.closed !== undefined) row.closed = ov.closed;
    // Removed stays removed, unless a newer email books or moves an interview
    // on it: then it's real after all and comes back (marked New).
    if (ov?.removed) {
      const revived = (row.changes ?? []).some((c) => c.at > ov.removed! && ["new", "booked", "time", "advanced", "offer"].includes(c.what));
      if (!revived) row.removed = true;
    }
    if (ov && etDate(ov.updated_at) > row.last_activity) row.last_activity = etDate(ov.updated_at);

    restoreHeldTimes(row);
    // Time passes: a booked interview whose time has gone by now needs a result.
    // One booked without a time we could read is taken as over after two weeks.
    for (const x of row.rounds) {
      if (x.state === "sched" && x.date && etMs(x.date, x.time) < input.nowMs) x.state = "wait";
      else if (x.state === "sched" && !x.date && x.at && Date.parse(x.at) < input.nowMs - UNTIMED_BOOKING_DAYS * 86400000) x.state = "wait";
    }

    // Gone quiet: no email and no hand edit for more than NO_RESPONSE_DAYS, and
    // nothing booked ahead. Not when a person has set the row open or closed.
    const upcoming = row.rounds.some((x) => x.state === "sched" && x.date);
    const failed = row.rounds.some((x) => x.state === "failed");
    if (ov?.closed === undefined && !row.closed && !row.offer && !failed && !upcoming && row.last_activity && row.last_activity < quietSince) {
      row.closed = "No response";
      row.auto_closed = true;
    }
  }
  return { rows, unplaced };
}
