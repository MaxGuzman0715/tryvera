import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { api } from "../api";
import { PageSwitch } from "../components/ListControls";
import type { ProgressOutcome, ProgressPerson, ProgressProcess, ProgressResponse } from "../types";
import { IconChart } from "../../ui/icons";

/**
 * Progress: how far résumés get. Résumés logged in Tryvera → companies that
 * replied → interviews → next rounds → offers, per person and for everyone.
 *
 * The server sends facts (server/src/progressBuild.ts); every number here is
 * counted from them in the browser, so switching person or period is instant.
 *
 * Two rules keep the rates honest:
 *  - Each person is counted only from the day their interviews started being
 *    recorded (first hiring email, or the first round on their imported sheet).
 *  - Interviews arrive days after the résumé. With "Line up with reply delay"
 *    on, the résumés counted are the ones made that many days earlier (each
 *    person's measured median delay), so a burst of résumés just before
 *    tracking began isn't credited to nobody, and last week's résumés aren't
 *    counted before their replies could have come.
 */

/* ---------- day maths on "YYYY-MM-DD" strings (UTC, so no DST surprises) ---------- */

const ms = (d: string) => Date.parse(d + "T00:00:00Z");
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const plus = (d: string, n: number) => iso(ms(d) + n * 86400_000);
const maxDay = (...d: string[]) => d.filter(Boolean).sort().at(-1) ?? "";
const monday = (d: string) => plus(d, -((new Date(ms(d)).getUTCDay() + 6) % 7));
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const short = (d: string) => (d ? `${MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}` : "");
const fmt = (n: number) => n.toLocaleString("en-US");
const pct = (a: number, b: number) => (b > 0 ? (a / b) * 100 : NaN);
const pctText = (v: number) => (Number.isNaN(v) ? "–" : v >= 10 || v === 0 ? `${Math.round(v)}%` : `${v.toFixed(1)}%`);
const oneIn = (a: number, b: number) => (a > 0 ? `1 in ${fmt(Math.round(b / a))}` : "–");

/* ---------- periods ---------- */

type PeriodKey = "all" | "90" | "30" | "month" | "last" | "custom";
const PERIODS: { key: PeriodKey; label: string }[] = [
  { key: "all", label: "All tracked" },
  { key: "90", label: "Last 90 days" },
  { key: "30", label: "Last 30 days" },
  { key: "month", label: "This month" },
  { key: "last", label: "Last month" },
  { key: "custom", label: "Custom" },
];

function periodRange(key: PeriodKey, today: string, from: string, to: string): { from: string; to: string } {
  const first = today.slice(0, 8) + "01";
  switch (key) {
    case "90": return { from: plus(today, -89), to: today };
    case "30": return { from: plus(today, -29), to: today };
    case "month": return { from: first, to: today };
    case "last": {
      const end = plus(first, -1);
      return { from: end.slice(0, 8) + "01", to: end };
    }
    case "custom": return { from, to: to && to < today ? to : today };
    default: return { from: "", to: today };
  }
}

/* ---------- counting ---------- */

const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[(s.length - 1) >> 1];
};

/** Each person's typical days from résumé to first interview email, from their own linked interviews (5+), else everyone's. */
function lagsOf(data: ProgressResponse): Map<string, number> {
  const linked = data.processes.filter((p) => p.lag !== null && p.stage >= 1);
  const pooled = Math.min(30, median(linked.map((p) => p.lag!)));
  const out = new Map<string, number>();
  for (const p of data.people) {
    const own = linked.filter((x) => x.person === p.key).map((x) => x.lag!);
    out.set(p.key, own.length >= 5 ? Math.min(30, median(own)) : pooled);
  }
  return out;
}

type Win = { person: ProgressPerson; lag: number; ivFrom: string; ivTo: string; resFrom: string; resTo: string };

type Counts = {
  resumes: number; replies: number; invited: number; held: number; next: number; final: number; offer: number;
  linked: number; outcomes: Record<ProgressOutcome, number>;
};

const emptyCounts = (): Counts => ({
  resumes: 0, replies: 0, invited: 0, held: 0, next: 0, final: 0, offer: 0, linked: 0,
  outcomes: { offer: 0, active: 0, rejected: 0, no_response: 0, withdrew: 0, closed: 0 },
});

function addCounts(a: Counts, b: Counts): Counts {
  const o = { ...a.outcomes };
  for (const k of Object.keys(o) as ProgressOutcome[]) o[k] += b.outcomes[k];
  return {
    resumes: a.resumes + b.resumes, replies: a.replies + b.replies, invited: a.invited + b.invited, held: a.held + b.held,
    next: a.next + b.next, final: a.final + b.final, offer: a.offer + b.offer, linked: a.linked + b.linked, outcomes: o,
  };
}

const inWin = (d: string, from: string, to: string) => d >= from && d <= to;

function countFor(data: ProgressResponse, w: Win): { counts: Counts; procs: ProgressProcess[] } {
  const c = emptyCounts();
  const key = w.person.key;
  for (const r of data.resumes) if (r.p === key && inWin(r.d, w.resFrom, w.resTo)) c.resumes += r.n;
  const procs = data.processes.filter((p) => p.person === key && inWin(p.start, w.ivFrom, w.ivTo));
  const rejOnly = data.rejections.filter((r) => r.p === key && inWin(r.d, w.ivFrom, w.ivTo)).length;
  c.replies = procs.length + rejOnly;
  for (const p of procs) {
    if (p.stage < 1) continue;
    c.invited++;
    if (p.stage >= 2) c.held++;
    if (p.stage >= 3) c.next++;
    if (p.stage >= 4) c.final++;
    if (p.stage >= 5) c.offer++;
    if (p.linked) c.linked++;
    c.outcomes[p.outcome]++;
  }
  return { counts: c, procs };
}

/* ---------- small pieces ---------- */

function Avatar({ p }: { p: Pick<ProgressPerson, "label" | "initials" | "hue"> }) {
  return (
    <span className={`sc-avatar p${p.hue % 6}`} title={p.label} aria-hidden="true">
      {p.initials || p.label.slice(0, 2).toUpperCase()}
    </span>
  );
}

const STAGE_NAME = ["Replied", "Invited", "Interviewed", "Next round", "Final round", "Offer"];

const OUTCOMES: { key: ProgressOutcome; label: string; hint: string }[] = [
  { key: "offer", label: "Offer", hint: "An offer came in" },
  { key: "active", label: "Still going", hint: "Open on the Schedule, with recent emails" },
  { key: "rejected", label: "Rejected", hint: "A rejection after the interview was offered or held" },
  { key: "no_response", label: "Went quiet", hint: "No email for 20+ days" },
  { key: "withdrew", label: "I withdrew", hint: "You withdrew" },
  { key: "closed", label: "Closed", hint: "Closed by hand for another reason (not remote, low budget…)" },
];

const store = {
  get(k: string): string | null {
    try { return localStorage.getItem(k); } catch { return null; }
  },
  set(k: string, v: string) {
    try { localStorage.setItem(k, v); } catch { /* private window: just don't remember */ }
  },
};

/* ---------- page ---------- */

export default function Progress() {
  const [data, setData] = useState<ProgressResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [person, setPerson] = useState<string>(() => store.get("pg.person") ?? "all");
  const [period, setPeriod] = useState<PeriodKey>(() => (store.get("pg.period") as PeriodKey) || "all");
  const [from, setFrom] = useState<string>(() => store.get("pg.from") ?? "");
  const [to, setTo] = useState<string>(() => store.get("pg.to") ?? "");
  const [align, setAlign] = useState<boolean>(() => store.get("pg.align") !== "0");

  useEffect(() => {
    api.getProgress().then(setData).catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);
  useEffect(() => {
    store.set("pg.person", person);
    store.set("pg.period", period);
    store.set("pg.from", from);
    store.set("pg.to", to);
    store.set("pg.align", align ? "1" : "0");
  }, [person, period, from, to, align]);

  const today = data?.today ?? iso(Date.now());
  const lags = useMemo(() => (data ? lagsOf(data) : new Map<string, number>()), [data]);
  const range = periodRange(period, today, from, to);
  const personKey = person !== "all" && data && !data.people.some((p) => p.key === person) ? "all" : person;

  /** The windows each person is counted in, or why they aren't. */
  const wins = useMemo(() => {
    const out: Win[] = [];
    const skipped: { person: ProgressPerson; why: string }[] = [];
    if (!data) return { out, skipped };
    for (const p of data.people) {
      if (personKey !== "all" && p.key !== personKey) continue;
      const lag = align ? lags.get(p.key) ?? 0 : 0;
      const days = data.resumes.filter((r) => r.p === p.key).map((r) => r.d).sort();
      const firstResume = days[0] ?? p.tracking_since;
      // Count from when interviews were recorded, and not before the first
      // résumé here could have produced one.
      const base = maxDay(p.tracking_since, plus(firstResume, lag));
      const ivFrom = maxDay(base, range.from);
      const ivTo = range.to;
      if (ivFrom > ivTo) {
        skipped.push({ person: p, why: base > ivTo ? `counted from ${short(base)}` : "nothing in this period" });
        continue;
      }
      out.push({ person: p, lag, ivFrom, ivTo, resFrom: plus(ivFrom, -lag), resTo: plus(ivTo, -lag) });
    }
    return { out, skipped };
  }, [data, personKey, align, lags, range.from, range.to]);

  const per = useMemo(() => (data ? wins.out.map((w) => ({ w, ...countFor(data, w) })) : []), [data, wins]);
  const total = useMemo(() => per.reduce((a, r) => addCounts(a, r.counts), emptyCounts()), [per]);
  const procs = useMemo(() => per.flatMap((r) => r.procs), [per]);

  if (error) return <div className="sc pg"><PageSwitch /><p className="error">{error}</p></div>;
  if (!data) return <div className="sc pg"><PageSwitch /><p className="dim">Loading…</p></div>;

  const peopleById = new Map(data.people.map((p) => [p.key, p]));

  return (
    <div className="sc pg">
      <PageSwitch />
      <header className="sc-head">
        <div>
          <h1>
            <IconChart />
            Interview progress
          </h1>
          <p className="sub">
            From the résumés logged here and the hiring emails the inbox bot read. Interviews that didn’t come from a Tryvera
            résumé count too. Days in ET.
          </p>
        </div>
      </header>

      <div className="pg-controls">
        <div className="sc-seg sc-people" role="tablist" aria-label="Person">
          <button type="button" role="tab" aria-selected={personKey === "all"} onClick={() => setPerson("all")}>
            Everyone
          </button>
          {data.people.map((p) => (
            <button key={p.key} type="button" role="tab" aria-selected={personKey === p.key} onClick={() => setPerson(p.key)} title={p.key}>
              <Avatar p={p} /> {p.label}
            </button>
          ))}
        </div>
        <div className="pg-row">
          <div className="sc-seg" role="tablist" aria-label="Period">
            {PERIODS.map((p) => (
              <button key={p.key} type="button" role="tab" aria-selected={period === p.key} onClick={() => setPeriod(p.key)}>
                {p.label}
              </button>
            ))}
          </div>
          {period === "custom" && (
            <span className="pg-dates">
              <input type="date" value={from} max={today} onChange={(e) => setFrom(e.target.value)} aria-label="From" />
              <span className="dim">to</span>
              <input type="date" value={to} max={today} onChange={(e) => setTo(e.target.value)} aria-label="To" />
            </span>
          )}
          <label className="pg-toggle" title="Interviews arrive days after the résumé. On: the résumés counted are the ones made that many days earlier, using each person’s measured delay.">
            <input type="checkbox" checked={align} onChange={(e) => setAlign(e.target.checked)} />
            Line up résumés with reply delay
          </label>
        </div>
      </div>

      <Coverage wins={wins.out} skipped={wins.skipped} align={align} />

      {wins.out.length === 0 ? (
        <div className="card pg-empty">No one was being tracked in this period. Try “All tracked”.</div>
      ) : (
        <>
          <Kpis c={total} />
          <Funnel c={total} />
          <div className="pg-grid">
            <Weekly data={data} wins={wins.out} />
            <Outcomes c={total} />
          </div>
          {personKey === "all" && per.length > 1 && <ByPerson rows={per} total={total} />}
          <Furthest procs={procs} people={peopleById} />
        </>
      )}

      <HowCounted untracked={data.untracked} lags={lags} people={data.people} />
    </div>
  );
}

/* ---------- what's being counted ---------- */

function Coverage({ wins, skipped, align }: { wins: Win[]; skipped: { person: ProgressPerson; why: string }[]; align: boolean }) {
  if (!wins.length && !skipped.length) return null;
  return (
    <div className="pg-coverage" aria-label="What is counted">
      {wins.map((w) => (
        <span key={w.person.key} className="pg-cov">
          <Avatar p={w.person} />
          <span>
            <b>{w.person.label}</b> interviews {short(w.ivFrom)} – {short(w.ivTo)}
            <span className="dim">
              {" "}· résumés {short(w.resFrom)} – {short(w.resTo)}
              {align && w.lag > 0 ? ` (${w.lag}-day delay)` : ""}
            </span>
          </span>
        </span>
      ))}
      {skipped.map((s) => (
        <span key={s.person.key} className="pg-cov off">
          <Avatar p={s.person} />
          <span>
            <b>{s.person.label}</b> <span className="dim">not in this period ({s.why})</span>
          </span>
        </span>
      ))}
    </div>
  );
}

/* ---------- headline numbers ---------- */

function Kpis({ c }: { c: Counts }) {
  const tiles = [
    { label: "Résumés sent", value: fmt(c.resumes), sub: "made in Tryvera" },
    { label: "Interviews", value: fmt(c.invited), sub: `${oneIn(c.invited, c.resumes)} résumés`, accent: true },
    { label: "Interview rate", value: pctText(pct(c.invited, c.resumes)), sub: "interviews ÷ résumés" },
    { label: "Passed a round", value: fmt(c.next), sub: `${pctText(pct(c.next, c.held))} of interviews held` },
    { label: "Offers", value: fmt(c.offer), sub: c.offer ? `${oneIn(c.offer, c.invited)} interviews` : "none yet" },
  ];
  return (
    <div className="pg-kpis">
      {tiles.map((t) => (
        <div key={t.label} className={`pg-kpi${t.accent ? " accent" : ""}`}>
          <span className="k">{t.label}</span>
          <b className="v">{t.value}</b>
          <span className="s">{t.sub}</span>
        </div>
      ))}
    </div>
  );
}

/* ---------- step by step ---------- */

function Funnel({ c }: { c: Counts }) {
  const steps = [
    { label: "Résumés sent", hint: "Résumés made in Tryvera", n: c.resumes },
    { label: "Companies replied", hint: "Any reply: a rejection, a test, an interview", n: c.replies },
    { label: "Interview offered", hint: "A company asked to meet (or booked a time)", n: c.invited },
    { label: "Interview held", hint: "At least one round took place", n: c.held },
    { label: "Next round", hint: "Passed the first interview, or a second round started", n: c.next },
    { label: "Final round", hint: "Reached the final round", n: c.final },
    { label: "Offer", hint: "An offer came in", n: c.offer },
  ];
  // The weakest step after the first interview, only where 20+ reached the step
  // above: 3 of 18 is too few to call a pattern.
  let drop = -1;
  let worst = Infinity;
  for (let i = 3; i < steps.length; i++) {
    if (steps[i - 1].n < 20) continue;
    const r = steps[i].n / steps[i - 1].n;
    if (r < worst) { worst = r; drop = i; }
  }
  return (
    <section className="card pg-card">
      <h2>Step by step</h2>
      <p className="pg-note">Each bar is the share that made it from the step above. The step that loses the most is marked.</p>
      <ol className="pg-funnel">
        {steps.map((s, i) => {
          const prev = i ? steps[i - 1].n : s.n;
          const share = i ? pct(s.n, prev) : 100;
          return (
            <li key={s.label} className={i === drop ? "drop" : ""}>
              <span className="lbl">
                <b>{s.label}</b>
                <small>{s.hint}</small>
              </span>
              <b className="n">{fmt(s.n)}</b>
              <span className="bar" role="img" aria-label={i ? `${pctText(share)} of ${steps[i - 1].label.toLowerCase()}` : "starting point"}>
                <span style={{ width: `${Number.isNaN(share) ? 0 : Math.max(share > 0 ? 1.5 : 0, Math.min(100, share))}%` }} />
              </span>
              <span className="conv">
                {i === 0 ? <span className="dim">start</span> : <>{pctText(share)} <span className="dim">of above</span></>}
                {i === drop && <em className="pg-tag">Biggest drop</em>}
              </span>
              <span className="of">{i >= 2 ? `${oneIn(s.n, c.resumes)} résumés` : ""}</span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/* ---------- week by week ---------- */

type Week = { start: string; resumes: number; invites: number; partial: boolean };

function Weekly({ data, wins }: { data: ProgressResponse; wins: Win[] }) {
  const weeks = useMemo(() => {
    const first = wins.map((w) => w.ivFrom).sort()[0];
    const last = wins.map((w) => w.ivTo).sort().at(-1)!;
    const list: Week[] = [];
    for (let d = monday(first); d <= last; d = plus(d, 7)) list.push({ start: d, resumes: 0, invites: 0, partial: plus(d, 6) > data.today });
    const idx = new Map(list.map((w, i) => [w.start, i]));
    for (const w of wins) {
      for (const r of data.resumes) {
        // Actual weeks here, no delay shift: what was sent that week.
        if (r.p !== w.person.key || r.d < w.ivFrom || r.d > w.ivTo) continue;
        const i = idx.get(monday(r.d));
        if (i !== undefined) list[i].resumes += r.n;
      }
      for (const p of data.processes) {
        if (p.person !== w.person.key || p.stage < 1 || p.start < w.ivFrom || p.start > w.ivTo) continue;
        const i = idx.get(monday(p.start));
        if (i !== undefined) list[i].invites++;
      }
    }
    return list;
  }, [data, wins]);
  const [hover, setHover] = useState<number | null>(null);

  const W = 640;
  const PAD_L = 34;
  const H = 92;
  const GAP = 26;
  const colW = (W - PAD_L) / Math.max(1, weeks.length);
  const barW = Math.max(4, Math.min(28, colW - 6));
  const maxR = Math.max(1, ...weeks.map((w) => w.resumes));
  const maxI = Math.max(1, ...weeks.map((w) => w.invites));
  const every = Math.ceil(weeks.length / 8);
  const top2 = H + GAP;
  const totalH = top2 + H + 22;

  const bars = (key: "resumes" | "invites", top: number, max: number, cls: string) =>
    weeks.map((w, i) => {
      const v = w[key];
      const h = v ? Math.max(2, (v / max) * (H - 16)) : 0;
      const x = PAD_L + i * colW + (colW - barW) / 2;
      return (
        <g key={`${key}${w.start}`}>
          {h > 0 && <path className={`${cls}${w.partial ? " partial" : ""}${hover === i ? " on" : ""}`} d={roundTop(x, top + H - h, barW, h)} />}
        </g>
      );
    });

  const hw = hover !== null ? weeks[hover] : null;
  return (
    <section className="card pg-card pg-weekly">
      <h2>Week by week</h2>
      <p className="pg-note">Résumés sent and new interviews each week (Mon–Sun). Each chart has its own scale.</p>
      <div className="pg-chart" onMouseLeave={() => setHover(null)}>
        <svg viewBox={`0 0 ${W} ${totalH}`} role="img" aria-label="Résumés and interviews per week">
          <text className="ttl" x={0} y={10}>Résumés sent <tspan className="ax">· busiest week {fmt(maxR)}</tspan></text>
          <line className="base" x1={PAD_L} x2={W} y1={H} y2={H} />
          {bars("resumes", 0, maxR, "b-res")}
          <text className="ttl" x={0} y={top2 + 10}>Interviews <tspan className="ax">· busiest week {fmt(maxI)}</tspan></text>
          <line className="base" x1={PAD_L} x2={W} y1={top2 + H} y2={top2 + H} />
          {bars("invites", top2, maxI, "b-int")}
          {weeks.map((w, i) =>
            i % every === 0 ? (
              <text key={w.start} className="ax" x={PAD_L + i * colW + colW / 2} y={totalH - 4} textAnchor="middle">{short(w.start)}</text>
            ) : null
          )}
          {weeks.map((w, i) => (
            <rect key={`hit${w.start}`} className="hit" x={PAD_L + i * colW} y={0} width={colW} height={top2 + H} onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} tabIndex={0} aria-label={`Week of ${short(w.start)}: ${w.resumes} résumés, ${w.invites} interviews`} />
          ))}
        </svg>
        {hw && (
          <div className="pg-tip" style={{ left: `${((PAD_L + hover! * colW + colW / 2) / W) * 100}%` }}>
            <b>Week of {short(hw.start)}{hw.partial ? " (so far)" : ""}</b>
            <span>{fmt(hw.resumes)} résumés</span>
            <span>{fmt(hw.invites)} interview{hw.invites === 1 ? "" : "s"}</span>
          </div>
        )}
      </div>
      <p className="pg-note dim">Faded bars are the current week, still filling in. Interviews lag résumés, so a busy résumé week shows up in interviews about one to two weeks later.</p>
    </section>
  );
}

/** A bar with 4px rounded top corners, square at the baseline. */
function roundTop(x: number, y: number, w: number, h: number): string {
  const r = Math.min(4, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

/* ---------- how interviews ended, where they came from ---------- */

function Outcomes({ c }: { c: Counts }) {
  const n = c.invited;
  const other = n - c.linked;
  return (
    <section className="card pg-card">
      <h2>How the interviews went</h2>
      {n === 0 ? (
        <p className="dim">No interviews in this period.</p>
      ) : (
        <>
          <div className="pg-stack" role="img" aria-label={OUTCOMES.map((o) => `${o.label} ${c.outcomes[o.key]}`).join(", ")}>
            {OUTCOMES.filter((o) => c.outcomes[o.key] > 0).map((o) => (
              <span key={o.key} className={`o-${o.key}`} style={{ flexGrow: c.outcomes[o.key] }} title={`${o.label}: ${c.outcomes[o.key]}`} />
            ))}
          </div>
          <ul className="pg-legend">
            {OUTCOMES.map((o) => (
              <li key={o.key} title={o.hint} className={c.outcomes[o.key] ? "" : "zero"}>
                <i className={`o-${o.key}`} />
                <span>{o.label}</span>
                <b>{fmt(c.outcomes[o.key])}</b>
                <span className="dim">{pctText(pct(c.outcomes[o.key], n))}</span>
              </li>
            ))}
          </ul>
          <h3 className="pg-h3">Where they came from</h3>
          <div className="pg-split" role="img" aria-label={`${c.linked} from a Tryvera résumé, ${other} from elsewhere`}>
            {c.linked > 0 && <span className="from-app" style={{ flexGrow: c.linked }} />}
            {other > 0 && <span className="from-else" style={{ flexGrow: other }} />}
          </div>
          <ul className="pg-legend two">
            <li><i className="from-app" /><span>From a Tryvera résumé</span><b>{fmt(c.linked)}</b><span className="dim">{pctText(pct(c.linked, n))}</span></li>
            <li title="Agencies, applications made outside the app, or ones the matcher couldn’t link"><i className="from-else" /><span>Elsewhere / not linked</span><b>{fmt(other)}</b><span className="dim">{pctText(pct(other, n))}</span></li>
          </ul>
        </>
      )}
    </section>
  );
}

/* ---------- per person ---------- */

function ByPerson({ rows, total }: { rows: { w: Win; counts: Counts }[]; total: Counts }) {
  const maxRate = Math.max(0.0001, ...rows.map((r) => pct(r.counts.invited, r.counts.resumes) || 0));
  const line = (label: ReactNode, c: Counts, key: string, cls = "", early = false) => {
    const rate = pct(c.invited, c.resumes);
    return (
      <tr key={key} className={cls}>
        <th scope="row">{label}</th>
        <td>{fmt(c.resumes)}</td>
        <td>{fmt(c.replies)}</td>
        <td><b>{fmt(c.invited)}</b></td>
        <td className="rate">
          {early ? (
            <span className="dim" title="Fewer than 14 days counted: too early for a rate">too early</span>
          ) : (
            <>
              <span className="mini"><span style={{ width: `${Number.isNaN(rate) ? 0 : Math.min(100, (rate / maxRate) * 100)}%` }} /></span>
              {pctText(rate)}
            </>
          )}
        </td>
        <td>{fmt(c.held)}</td>
        <td>{fmt(c.next)}</td>
        <td>{fmt(c.final)}</td>
        <td>{fmt(c.offer)}</td>
      </tr>
    );
  };
  return (
    <section className="card pg-card">
      <h2>By person</h2>
      <div className="pg-table-wrap">
        <table className="pg-table">
          <thead>
            <tr>
              <th scope="col">Person</th>
              <th scope="col">Résumés</th>
              <th scope="col">Replied</th>
              <th scope="col">Interviews</th>
              <th scope="col">Interview rate</th>
              <th scope="col">Held</th>
              <th scope="col">Next round</th>
              <th scope="col">Final</th>
              <th scope="col">Offers</th>
            </tr>
          </thead>
          <tbody>
            {[...rows]
              .sort((a, b) => Number(daysIn(a.w) < 14) - Number(daysIn(b.w) < 14) || (pct(b.counts.invited, b.counts.resumes) || 0) - (pct(a.counts.invited, a.counts.resumes) || 0))
              .map((r) =>
                line(
                  <span className="who"><Avatar p={r.w.person} />{r.w.person.label}<small className="dim">from {short(r.w.ivFrom)}</small></span>,
                  r.counts,
                  r.w.person.key,
                  "",
                  daysIn(r.w) < 14
                )
              )}
            {line("Everyone", total, "all", "total")}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const daysIn = (w: Win) => Math.round((ms(w.ivTo) - ms(w.ivFrom)) / 86400_000) + 1;

/* ---------- furthest along ---------- */

const OUTCOME_LABEL: Record<ProgressOutcome, string> = {
  offer: "Offer", active: "Still going", rejected: "Rejected", no_response: "Went quiet", withdrew: "Withdrew", closed: "Closed",
};

function Furthest({ procs, people }: { procs: ProgressProcess[]; people: Map<string, ProgressPerson> }) {
  const top = procs
    .filter((p) => p.stage >= 3)
    .sort((a, b) => b.stage - a.stage || b.start.localeCompare(a.start))
    .slice(0, 12);
  if (!top.length) return null;
  return (
    <section className="card pg-card">
      <h2>Furthest along</h2>
      <p className="pg-note">Every interview in this period that got past the first round. Click one to open it on the Schedule.</p>
      <ul className="pg-far">
        {top.map((p) => {
          const who = people.get(p.person);
          return (
            <li key={p.id}>
              <Link to={`/schedule?row=${encodeURIComponent(p.id)}`}>
                {who && <Avatar p={who} />}
                <span className="co">
                  <b>{p.company}</b>
                  <small>{p.role || "—"}</small>
                </span>
                <span className={`pg-stage s${p.stage}`}>{STAGE_NAME[p.stage]}</span>
                {p.outcome === "offer" ? <span /> : <span className={`pg-out o-${p.outcome}`}>{OUTCOME_LABEL[p.outcome]}</span>}
                <span className="dim when">{short(p.start)}</span>
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/* ---------- the rules, written down ---------- */

function HowCounted({ untracked, lags, people }: { untracked: ProgressResponse["untracked"]; lags: Map<string, number>; people: ProgressPerson[] }) {
  return (
    <details className="card pg-how">
      <summary>How this is counted</summary>
      <ul>
        <li><b>One interview = one row on the Schedule</b> (person + company + role), however many emails it took. Interviews that didn’t come from a Tryvera résumé (agencies, older applications) are counted too.</li>
        <li><b>Counted from when tracking began</b> for each person: their first hiring email, or the first round on a sheet they imported. Résumés from before then aren’t counted, so they don’t pull the rate down.</li>
        <li>
          <b>Reply delay:</b> interviews arrive days after the résumé. Measured median from résumé to the first interview email:{" "}
          {people.map((p, i) => (
            <span key={p.key}>{i ? ", " : ""}{p.label} {lags.get(p.key) ?? 0} days</span>
          ))}
          . With “Line up résumés with reply delay” on, the résumés counted are the ones made that many days before each interview day.
        </li>
        <li><b>Companies replied</b> = interviews + companies that only sent a rejection. Rejections are known only from each person’s first email ({people.map((p) => `${p.label} ${short(p.emails_since)}`).join(", ")}).</li>
        <li><b>Interview held</b> = a round is passed, or its date has come. A rejection with no meeting date isn’t counted as held. <b>Next round</b> = the first round was passed or a later one started.</li>
        <li>Removed Schedule rows and failed generations are left out. Fix a row on the Schedule and this page follows.</li>
      </ul>
      {untracked.length > 0 && (
        <p className="dim">
          Not measured (no hiring emails connected): {untracked.map((u) => `${u.label} (${fmt(u.resumes)} résumés)`).join(", ")}.
        </p>
      )}
    </details>
  );
}
