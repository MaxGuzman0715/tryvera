import type { LlmRuntimeConfig } from "./llmClient.js";

/**
 * Résumé check: a second, read-only pass after the résumé is written. It never edits the
 * résumé; it lists the OBVIOUS misalignments an interviewer would catch, so the person can
 * fix them in the Word copy before uploading. Generation logic and prompts are untouched.
 */

export type ResumeIssue = {
  severity: "high" | "medium";
  where: string; // company name, "Summary" or "Skills"
  quote: string; // exact text from the résumé
  problem: string;
  fix: string;
};

export type ResumeCheck = { issues: ResumeIssue[]; fit: string };

export const RESUME_CHECK_PROMPT = `You are a sharp hiring manager and recruiter screening a résumé before the candidate submits it.
Your ONLY job: find the OBVIOUS misalignments an interviewer or recruiter would catch and ask about - the kind
that make the candidate look like the résumé was invented - and give a ready-to-paste replacement for each.
You do not judge style.

You receive JSON with: target (company, role), job_description, employers (what the candidate's real employers ARE:
company, title, dates, location, and the profile's own description of the work there), profile_note, and resume
(the full résumé text).

WORK THROUGH IT SYSTEMATICALLY. First read EVERY bullet of each DIRECT employer (not the consulting one) one by
one and ask: "would this employer's own engineers say they do this, on this infrastructure?" Then read the rest.

FLAG, in this order of importance:
1. EMPLOYER REALITY - a claim that contradicts what that employer actually is or does: its business and products,
   how it hosts its systems (public cloud vs on-premise, WHICH cloud), whether it is classified/air-gapped,
   regulated, its scale. Use the employers block AND well-known public facts about the company (for example a
   public fintech's known cloud provider). Flag only when you are confident; say which fact it contradicts.
2. WRONG PLACE - the TARGET company's own domain, product type or workload written into a DIRECT employer's
   bullets (GPU kernels inside a brokerage ledger, test scoring inside a defence platform, a marketing site inside
   a data platform). Consulting/client engagements may legitimately carry other industries; direct employers may not.
3. TIMELINE - technology claimed before it existed, or dates that contradict each other.
4. FIGURES - a number that is implausible for that employer, has the wrong unit for its noun, does not measure
   what its own bullet did, or contradicts another number in the same résumé.
5. INCOHERENT TECH - tools that do not work together or do not fit the setting (Helm charts on ECS,
   CloudFormation for on-premise networks, two competing tools for one single job in one bullet).
6. SENIORITY / OWNERSHIP - claims beyond the stated title (owning a whole flagship product, managing people).

NEVER FLAG:
- A tool, language or skill just because it is missing from the employers block. The profile is incomplete on
  purpose; job-description technology in bullets and skills is expected and fine.
- Wording, style, length, bullet order, buzzwords, or anything that is a matter of taste.
- The consulting employer's client engagements for being in a different industry - that is their purpose.
- Employer NAMES, rebrands, former or legal names, office locations or team names (e.g. a company that later
  renamed itself, or which office a team sat in). The candidate has already decided how each employer is named.

Each issue: "severity" ("high" = an interviewer would very likely catch it; "medium" = could raise a question),
"where" (the company name, or "Summary" / "Skills"), "quote" (the WHOLE bullet or line, copied EXACTLY from the
résumé, without the leading "- "), "problem" (one plain-English sentence), and "fix": a COMPLETE REPLACEMENT the
candidate can paste over the quote as-is. A replacement bullet:
- opens with a past-tense action verb, ends with a period, about the same length as the original;
- describes work THAT employer really does, on its real infrastructure, keeping the job's technologies and
  type of work wherever they are true for that employer (the résumé must still match the job);
- removes the problem completely; keeps the original figure only if it is plausible, otherwise drops it -
  never invents a new one.
For a Skills or Summary line the fix is the corrected full line. Only if nothing true can be said, "Delete this bullet".

Also "fit": ONE sentence on any HARD requirement of the job the candidate plainly cannot meet (a required
degree, years in a specific language, on-site location, citizenship/clearance), or "" if none.

At most 12 issues, high severity first. If the résumé is clean, return an empty list - do not invent issues.
Output ONLY: {"issues":[{"severity":"","where":"","quote":"","problem":"","fix":""}],"fit":""}`;

type ProfileLike = {
  note?: string;
  experience: Array<{
    company: string;
    title?: string;
    location?: string;
    startDate?: string;
    endDate?: string;
    bullets?: unknown;
    notes?: string;
  }>;
};

export function buildResumeCheckInput(args: {
  companyName: string;
  roleName: string;
  jobDescription: string;
  profile: ProfileLike;
  resumeMarkdown: string;
}): string {
  const bulletText = (b: unknown): string => {
    if (Array.isArray(b)) return b.map(String).join(" ");
    if (typeof b === "string") {
      try {
        const p = JSON.parse(b);
        return Array.isArray(p) ? p.map(String).join(" ") : b;
      } catch {
        return b;
      }
    }
    return "";
  };
  const input = {
    target: { company: args.companyName, role: args.roleName },
    job_description: args.jobDescription.slice(0, 12000),
    employers: args.profile.experience.map((e) => ({
      company: e.company,
      title: e.title ?? "",
      dates: `${e.startDate ?? ""} – ${e.endDate ?? ""}`,
      location: e.location ?? "",
      what_the_work_was: bulletText(e.bullets).slice(0, 2500),
      notes: (e.notes ?? "").slice(0, 800),
    })),
    profile_note: (args.profile.note ?? "").slice(0, 1500),
    resume: args.resumeMarkdown,
  };
  return `${JSON.stringify(input, null, 2)}\n\nReturn the JSON now. Output only the JSON object.`;
}

export function normalizeResumeCheck(raw: unknown): ResumeCheck {
  const o = (raw ?? {}) as { issues?: unknown; fit?: unknown };
  const issues = (Array.isArray(o.issues) ? o.issues : [])
    .map((x) => x as Record<string, unknown>)
    .map((x) => ({
      severity: String(x.severity ?? "").toLowerCase() === "high" ? ("high" as const) : ("medium" as const),
      where: String(x.where ?? "").trim(),
      quote: String(x.quote ?? "").trim(),
      problem: String(x.problem ?? "").trim(),
      fix: String(x.fix ?? "").trim(),
    }))
    .filter((x) => x.quote && x.problem)
    .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "high" ? -1 : 1));
  return { issues, fit: String(o.fit ?? "").trim() };
}

/** Plain-text report saved beside the résumé (opens in Notepad next to the .docx). */
export function formatResumeCheck(check: ResumeCheck, header: { company: string; role: string; profile: string }): string {
  const lines: string[] = [];
  lines.push(`RÉSUMÉ CHECK — ${header.profile} → ${header.company}, ${header.role}`);
  const high = check.issues.filter((i) => i.severity === "high").length;
  lines.push(
    check.issues.length
      ? `${check.issues.length} issue(s), ${high} high. Find each quote in the Word file with Ctrl+F.`
      : "No obvious misalignments found."
  );
  if (check.fit) lines.push("", `JOB FIT: ${check.fit}`);
  check.issues.forEach((i, n) => {
    lines.push(
      "",
      `${n + 1}. [${i.severity.toUpperCase()}] ${i.where}`,
      `   Résumé says:  "${i.quote}"`,
      `   Problem:      ${i.problem}`,
      `   Replace with: ${i.fix}`
    );
  });
  lines.push("", "This check is AI-generated: it can miss things and can be wrong. You decide what to change.");
  return lines.join("\r\n") + "\r\n";
}

/**
 * Merge several check runs. One check misses things at random, so the app runs it more than once
 * and keeps the union. Two findings on the same résumé line are one issue: the higher severity wins,
 * then the longer replacement.
 */
export function mergeResumeChecks(checks: ResumeCheck[], resumeMarkdown: string): ResumeCheck {
  const norm = (t: string) => t.toLowerCase().replace(/^[-*•]\s*/, "").replace(/[^a-z0-9]+/g, " ").trim();
  const lines = resumeMarkdown.split(/\r?\n/).map(norm).filter(Boolean);
  const keyOf = (quote: string) => {
    const q = norm(quote);
    const probe = q.slice(0, 60);
    const line = lines.find((l) => l.includes(probe) || (l.length > 20 && q.includes(l.slice(0, 60))));
    return line ?? q;
  };
  const byKey = new Map<string, ResumeIssue>();
  for (const c of checks) {
    for (const i of c.issues) {
      const k = keyOf(i.quote);
      const prev = byKey.get(k);
      const better =
        !prev ||
        (i.severity === "high" && prev.severity !== "high") ||
        (i.severity === prev.severity && i.fix.length > prev.fix.length);
      if (better) byKey.set(k, i);
    }
  }
  const issues = [...byKey.values()].sort((a, b) =>
    a.severity === b.severity ? 0 : a.severity === "high" ? -1 : 1
  );
  return { issues, fit: checks.map((c) => c.fit).find(Boolean) ?? "" };
}

/** The checker always reasons at medium effort, whatever the résumé step used. */
export function checkerLlm(base: LlmRuntimeConfig): LlmRuntimeConfig {
  return { ...base, reasoningEffort: "medium" };
}

// ─── Fix pass ────────────────────────────────────────────────────────────────
// The check's findings go back to the SAME résumé writer, with the SAME system prompt and the SAME
// input, plus its own previous output and the problem list. So the fix obeys every rule the
// résumé was written under (bullet and figure counts, client named once, one tool per job, JD-tool
// coverage), instead of an outside model patching lines freehand.

export type TailoredContent = { summary: string; companies: { company: string; bullets: string[] }[] };

function sectionStart(lines: string[], company: string): number {
  const c = company.trim().toLowerCase();
  return lines.findIndex((l) => {
    if (!l.startsWith("### ")) return false;
    const head = l.slice(4).trim().toLowerCase();
    return head === c || head.startsWith(c + " |") || head.startsWith(c + " (");
  });
}

/** The summary and the bullets of the tailored companies, read back out of the résumé Markdown. */
export function extractTailored(md: string, companies: string[]): TailoredContent {
  const lines = md.split(/\r?\n/);
  const sIdx = lines.findIndex((l) => /^##\s+summary\b/i.test(l));
  const summary: string[] = [];
  if (sIdx >= 0) for (let i = sIdx + 1; i < lines.length && !lines[i]!.startsWith("#"); i++) if (lines[i]!.trim()) summary.push(lines[i]!.trim());
  const out: TailoredContent = { summary: summary.join(" "), companies: [] };
  for (const company of companies) {
    const at = sectionStart(lines, company);
    if (at < 0) continue;
    const bullets: string[] = [];
    for (let i = at + 1; i < lines.length && !lines[i]!.startsWith("#"); i++) {
      const l = lines[i]!;
      if (l.startsWith("- ") || l.startsWith("* ")) bullets.push(l.slice(2).trim());
    }
    out.companies.push({ company, bullets });
  }
  return out;
}

/** Put a corrected summary and bullets back into the Markdown, leaving everything else as it was. */
export function applyTailored(md: string, fixed: TailoredContent): string {
  const lines = md.split(/\r?\n/);
  if (fixed.summary.trim()) {
    const sIdx = lines.findIndex((l) => /^##\s+summary\b/i.test(l));
    if (sIdx >= 0) {
      let end = sIdx + 1;
      while (end < lines.length && !lines[end]!.startsWith("#")) end++;
      // keep the blank line before the next heading
      lines.splice(sIdx + 1, end - (sIdx + 1), fixed.summary.trim(), "");
    }
  }
  for (const c of fixed.companies) {
    if (!c.bullets?.length) continue;
    const at = sectionStart(lines, c.company);
    if (at < 0) continue;
    let first = -1;
    let last = -1;
    for (let i = at + 1; i < lines.length && !lines[i]!.startsWith("#"); i++) {
      const l = lines[i]!;
      if (l.startsWith("- ") || l.startsWith("* ")) {
        if (first < 0) first = i;
        last = i;
      }
    }
    if (first < 0) continue;
    lines.splice(first, last - first + 1, ...c.bullets.map((b) => `- ${String(b).trim()}`));
  }
  return lines.join("\n");
}

/** The writer's original input, plus its own previous output and the reviewer's problem list. */
export function buildRepairUser(originalUser: string, previous: TailoredContent, issues: ResumeIssue[]): string {
  const problems = issues.map((i, n) => ({
    n: n + 1,
    company: i.where,
    line: i.quote,
    problem: i.problem,
    suggested_direction: i.fix,
  }));
  return (
    originalUser.replace(/\s*Return the JSON now\.[\s\S]*$/, "") +
    `\n\n════════ REVISION ════════\n` +
    `Above is the same input you were given. Below is the JSON you returned for it, and the problems a reviewer found in it.\n` +
    `Return the FULL corrected JSON in the same OUTPUT SCHEMA, for the same companies.\n` +
    `- Fix EVERY listed problem. A problem in the DIRECT company is fixed by rewriting that bullet as work this employer really does on its real systems, keeping the job's technologies and type of work wherever they are true there.\n` +
    `- Nothing the job asks for may be lost: whatever business, product or requirement leaves the direct company MUST be carried by the consulting company instead, by rewriting one of its existing bullets, so bullet counts stay the same.\n` +
    `- Keep every bullet that was not flagged word for word, unless it has to change to carry a moved requirement.\n` +
    `- Every rule in your instructions still applies: bullet counts, figures per company and their kinds, the client named once per engagement, one tool per job, no hedges, no em dash, every jd_tools technology in a bullet.\n` +
    `- Never add a new figure; you may drop one that was flagged. Change the summary only if it was flagged.\n\n` +
    `YOUR PREVIOUS OUTPUT:\n${JSON.stringify(previous, null, 2)}\n\n` +
    `PROBLEMS FOUND:\n${JSON.stringify(problems, null, 2)}\n\n` +
    `Return the JSON now. Output only the JSON object.`
  );
}

/** Accept the fixed output only if it is a whole, sane résumé section; otherwise keep the original. */
export function acceptRepair(previous: TailoredContent, fixed: unknown): TailoredContent | null {
  const f = fixed as Partial<TailoredContent> | null;
  if (!f || !Array.isArray(f.companies)) return null;
  const out: TailoredContent = { summary: typeof f.summary === "string" ? f.summary : previous.summary, companies: [] };
  for (const p of previous.companies) {
    const m = f.companies.find((c) => String(c?.company ?? "").trim().toLowerCase() === p.company.trim().toLowerCase());
    const bullets = Array.isArray(m?.bullets) ? m!.bullets.map(String).map((b) => b.trim()).filter(Boolean) : [];
    // a fix that collapses a section is worse than the problem it fixes
    if (bullets.length < Math.min(5, p.bullets.length)) return null;
    out.companies.push({ company: p.company, bullets });
  }
  return out;
}

/** Plain-text record of what the fix pass changed, for the review file. */
export function describeRepair(before: TailoredContent, after: TailoredContent): string {
  const lines: string[] = [];
  if (before.summary !== after.summary) lines.push("", "[Summary] rewritten", `   was: ${before.summary}`, `   now: ${after.summary}`);
  for (const b of before.companies) {
    const a = after.companies.find((c) => c.company === b.company);
    if (!a) continue;
    const removed = b.bullets.filter((x) => !a.bullets.includes(x));
    const added = a.bullets.filter((x) => !b.bullets.includes(x));
    if (!removed.length && !added.length) continue;
    lines.push("", `[${b.company}] ${removed.length} bullet(s) replaced`);
    removed.forEach((x) => lines.push(`   - was: ${x}`));
    added.forEach((x) => lines.push(`   + now: ${x}`));
  }
  return lines.join("\r\n");
}

/** Job tools that were in the tailored bullets before the fix and are in none after it. */
export function lostTools(tools: string[], before: TailoredContent, after: TailoredContent): string[] {
  const text = (c: TailoredContent) => c.companies.flatMap((x) => x.bullets).join(" | ").toLowerCase();
  const b = text(before);
  const a = text(after);
  return [...new Set(tools.map((t) => t.trim()).filter(Boolean))].filter((t) => {
    const k = t.toLowerCase();
    return b.includes(k) && !a.includes(k);
  });
}

/** Second fix request when the first one dropped job tools: put them back, in the consulting company. */
export function buildRestoreUser(originalUser: string, current: TailoredContent, missing: string[]): string {
  return (
    originalUser.replace(/\s*Return the JSON now\.[\s\S]*$/, "") +
    `

════════ REVISION ════════
` +
    `Below is your current output. These job technologies are now missing from every bullet and MUST be named again, ` +
    `in the CONSULTING company's bullets (rewrite existing bullets; keep bullet counts): ${missing.join(", ")}.
` +
    `Change nothing else. Every rule in your instructions still applies.

` +
    `YOUR CURRENT OUTPUT:
${JSON.stringify(current, null, 2)}

` +
    `Return the JSON now. Output only the JSON object.`
  );
}

/** The individual items of the résumé's Skills section ("**Category:** a, b, c" lines). */
export function skillsSectionItems(md: string): string[] {
  const parts = md.split(/^##\s+skills\b.*$/im);
  if (parts.length < 2) return [];
  const block = parts[1]!.split(/^##\s/m)[0] ?? "";
  return block
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*\*\*[^*]+\*\*\s*/, "").replace(/^[^:]{1,60}:\s*/, ""))
    .flatMap((l) => l.split(/,\s*/))
    .map((t) => t.replace(/\(.*?\)/g, "").trim())
    .filter((t) => t.length >= 2 && t.length <= 40);
}

// ---------------------------------------------------------------------------------------------
// Code guards on the fix pass (no model call). The fix is told "no new figures" and "keep the
// direct employer to its real work", and was measured breaking both: it invented "4.6 million
// records per day" / "22%", and wrote "ledger" / "month-end" into ANVIL while fixing a ledger
// bullet. Each guarded bullet is put back to what it was before the fix (or, if that bullet was
// itself flagged, to the checker's own replacement).
// ---------------------------------------------------------------------------------------------

/** Figures in a text: standalone numbers, not part of a name (S3, EC2, GPT-4) and not years. */
function figures(text: string): string[] {
  return (text.match(/(?<![\w.-])\d[\d,.]*/g) ?? [])
    .map((n) => n.replace(/[,.]+$/, "").replace(/,/g, ""))
    .filter((n) => n && !/^(19|20)\d\d$/.test(n));
}

const STOP = new Set(
  "with from that this into their they them were been have using used across while where which when within over under about after before through between other more most such each every than also only same both based including".split(" ")
);

function words(text: string): Set<string> {
  return new Set(((text ?? "").toLowerCase().match(/[a-z][a-z0-9+#./-]*[a-z0-9+#]/g) ?? []).filter((w) => w.length >= 4 && !STOP.has(w)));
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * Words the check objected to in the DIRECT employer: in a flagged bullet, gone from the checker's
 * replacement, in the job description, and not part of how the profile describes that employer.
 */
export function flaggedWords(issues: ResumeIssue[], directCompany: string, jobDescription: string, directProfileText: string): string[] {
  const jd = words(jobDescription);
  const real = words(directProfileText);
  const dc = norm(directCompany);
  const mine = issues.filter((i) => norm(i.where) === dc);
  // A word the checker itself uses in ANY replacement for this employer is acceptable there
  // (measured: "schema", "engine" were otherwise banned and tripped the guard for nothing).
  const okInFix = new Set(mine.flatMap((i) => [...words(i.fix)]));
  const out = new Set<string>();
  for (const i of mine) {
    for (const w of words(i.quote)) if (!okInFix.has(w) && jd.has(w) && !real.has(w)) out.add(w);
  }
  return [...out];
}

export type FixGuardResult = { guarded: TailoredContent; reverted: string[] };

/**
 * Bullet i of the fix is paired with bullet i before it (same company, same count; the writer
 * keeps counts). A fixed bullet with a figure that appeared nowhere before the fix, or (direct
 * employer only) a flagged word, is put back.
 */
export function guardFix(
  before: TailoredContent,
  after: TailoredContent,
  issues: ResumeIssue[],
  directCompany: string,
  banned: string[]
): FixGuardResult {
  const known = new Set(figures([before.summary, ...before.companies.flatMap((c) => c.bullets)].join(" ")));
  const newFigure = (t: string) => figures(t).find((n) => !known.has(n));
  const bannedIn = (t: string) => {
    const w = words(t);
    return banned.find((b) => w.has(b));
  };
  const reverted: string[] = [];
  const replacementFor = (old: string) => {
    const hit = issues.find((i) => norm(i.quote) === norm(old));
    return hit && hit.fix.trim() ? hit.fix.trim() : old;
  };
  let summary = after.summary;
  const sumFig = newFigure(summary);
  if (sumFig) {
    reverted.push(`[Summary] new figure "${sumFig}"; previous summary kept`);
    summary = before.summary;
  }
  const companies = after.companies.map((a) => {
    const b = before.companies.find((c) => c.company === a.company);
    if (!b || b.bullets.length !== a.bullets.length) return a;
    const isDirect = norm(a.company) === norm(directCompany);
    const bullets = a.bullets.map((x, i) => {
      if (x === b.bullets[i]) return x;
      const fig = newFigure(x);
      const word = isDirect ? bannedIn(x) : undefined;
      if (!fig && !word) return x;
      const back = replacementFor(b.bullets[i]!);
      if (back === x) return x;
      reverted.push(
        `[${a.company}] ${fig ? `invented figure "${fig}"` : `flagged word "${word}" came back`}:\r\n   dropped: ${x}\r\n   kept:    ${back}`
      );
      return back;
    });
    return { company: a.company, bullets };
  });
  return { guarded: { summary, companies }, reverted };
}
