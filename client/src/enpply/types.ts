export type Experience = {
  company: string;
  location?: string;
  title: string;
  startDate: string;
  endDate: string;
  bullets?: string[];
  paragraphs?: string[];
  projectName?: string;
  rawLines?: string;
  notes?: string;
  /** True when this employer is a consulting / client-services firm. */
  consulting?: boolean;
};

export type Education = {
  school: string;
  degree: string;
  field: string;
  /** From date (required; freeform, e.g. Sep 2018). */
  startDate: string;
  /** To date (required; freeform, e.g. Jun 2022 or Present). */
  endDate: string;
};

export type Profile = {
  id: string;
  basic: {
    fullName: string;
    title?: string;
    email: string;
    phone?: string;
    location: string;
    summary?: string;
    linkedin?: string;
    github?: string;
    portfolio?: string;
  };
  experience: Experience[];
  skills: string[];
  education: Education[];
  /** Non-engineering roles printed verbatim under their own heading after Experience. */
  otherExperience?: { heading: string; entries: Experience[] };
};

export type ApplicationLogEntry = {
  id: string;
  run_uuid?: string;
  created_at: string;
  company_name: string;
  role_name: string;
  resume_profile: string;
  theme: string;
  job_link: string;
  recruiter_name?: string;
  status: string;
  status_step?: string;
  tracking_status?: "pending" | "in_process" | "failed";
  /** Stage set by hand; unset = derived from linked interview emails. */
  pipeline_stage?: PipelineStage;
  note?: string;
  /** Short failure summary when status is failed (from server). */
  generation_error?: string;
  output_folder: string;
  /**
   * Server-resolved absolute form of `output_folder` (via the project root).
   * Populated by the listing endpoint so the Logs page can offer a Copy-path
   * button without a per-row round-trip. Empty string when no output folder
   * has been assigned yet (still-queued runs).
   */
  output_folder_abs?: string;
  result_file: string;
  /** RBAC: id of the user who created this run. Optional for legacy rows. */
  user_id?: string;
  /** Cached user email at generation time (admin display). */
  user_email?: string;
  /**
   * When this run was rejected as a duplicate, the id of the pre-existing run
   * it duplicates. Such rows are throwaway markers — the clients surface them
   * then delete them, so they don't litter Logs.
   */
  duplicate_of?: string;
};

/** Mirrors server InterviewMatchStatus. */
export type InterviewMatchStatus = "auto_matched" | "needs_check" | "confirmed" | "not_from_tryvera" | "ignored";

export type InterviewAppSummary = {
  id: string;
  company_name: string;
  role_name: string;
  resume_profile: string;
  created_at: string;
  job_link: string;
};

/** One hiring email flagged by the Slack triage bot. */
export type InterviewEvent = {
  id: string;
  received_at: string;
  verdict: "ACTION" | "MAYBE" | "REJECTION";
  kind: string | null;
  company: string;
  role: string;
  reason: string;
  asked: string;
  deadline: string;
  subject: string;
  sender: string;
  sender_addr: string;
  to: string;
  to_addr: string;
  permalink: string;
  handled: boolean;
  handled_at?: string;
  handled_by?: string;
  /** Done/Reopen clicked here, not yet applied to the Slack card. */
  handled_pending?: boolean;
  /** Booked interview time read from the email body (ET). */
  meeting_date?: string;
  meeting_time?: string;
  profile_ids: string[];
  application_id: string | null;
  application: InterviewAppSummary | null;
  match_status: InterviewMatchStatus;
  match_note: string;
  candidate_ids: string[];
  status_by?: string;
  status_at?: string;
  note?: string;
};

/** Per-application roll-up shown on Application Logs. */
export type InterviewSummary = {
  count: number;
  open: number;
  unconfirmed: number;
  latest_at: string;
  latest_kind: string | null;
  latest_verdict: string;
  stage_auto: PipelineStage;
};

/** Mirrors server PIPELINE_STAGES. */
export type PipelineStage = "applied" | "screening" | "interviewing" | "offer" | "rejected" | "withdrawn";

export type GenerationOptions = {
  gen_resume: boolean;
  gen_cover_letter?: boolean;
  /** Legacy runs only; same meaning as `gen_cover_letter`. */
  gen_cv?: boolean;
  gen_answers: boolean;
  gen_fit_answer: boolean;
  ignore_duplicate_check: boolean;
};

export type ResultJson = {
  id: string;
  run_uuid?: string;
  created_at: string;
  company_name: string;
  role_name: string;
  job_link: string;
  recruiter_name?: string;
  resume_profile: string;
  theme: string;
  /** Full JD text captured for this run (optional on older runs). */
  job_description?: string;
  /** The final generated résumé as Markdown — the exact tailored output. */
  resume_markdown?: string;
  /** Full application/apply-form page text for this run (separate from the JD). */
  apply_form?: string;
  /** Relative persisted path (portable). */
  output_folder: string;
  /** Absolute path computed server-side for local debugging only. */
  output_folder_abs?: string;
  /** Echo of what was requested for this run (optional on older results). */
  generation_options?: GenerationOptions;
  llm_config?: {
    light: LlmModelConfig;
    heavy: LlmModelConfig;
    tiers: Record<LlmFunc, LlmTier>;
  };
  metadata: {
    role_summary: string;
    key_requirements: string[];
    questions: string[];
    warnings: string[];
  };
  artifacts: Record<string, string>;
  artifact_status: Record<string, string>;
  artifact_errors?: Record<string, string>;
  answers: { question: string; answer: string }[];
  quick_reference: {
    what_to_remember: string[];
    top_talking_points: string[];
  };
  status: string;
  error?: string;
  llm_fallback_used?: boolean;
  /** Last computed JD↔résumé match score (from the Result page button). */
  match_score?: MatchScoreSummary;
  /** Follow-up Q&A history from the Result page (oldest first). */
  followups?: FollowupQa[];
  /** Full K-structure from the merged extraction step. */
  extraction_detail?: KExtraction;
  /** Bullets-based résumé tailoring detail. */
  tailoring?: TailoringDetail;
};

export type TailoringDetail = {
  /** The two divergent JD reframings; `company` is which company each drove (A → anchor, B → consulting). */
  variations: {
    label: string;
    angle?: string;
    reframed_jd: string;
    summary_lines: string[];
    company?: string;
  }[];
  /** The 2 client industries selected for the consulting company's engagements. */
  industries: string[];
  /** Per-domain relevance scores (1-3) that drove the skills section ordering/trim. */
  domain_scores: { domain: string; score: 1 | 2 | 3 }[];
  /** Niche tools dropped from tailoring. */
  rare_nice_to_haves: string[];
  /** Per company: how its bullets were sourced, and the resulting bullet count. */
  companies: {
    company: string;
    /** anchor = tailored live from variation A; consulting = variation B + industry engagements; older = stored bullets. */
    role: "anchor" | "consulting" | "older";
    /** For a consulting company, the industries whose engagements it absorbed. */
    industries?: string[];
    bullet_count: number;
  }[];
};

export type FollowupQa = {
  question: string;
  answer: string;
  llm: { provider: LlmProvider; model: string };
  asked_at: string;
};

export type KeywordImportance = "required" | "preferred" | "nice_to_have";
export type KeywordMatchStatus = "yes" | "partial" | "no";

export type KeywordMatch = {
  keyword: string;
  importance: KeywordImportance;
  status: KeywordMatchStatus;
  evidence: string;
};

export type CredibilityReport = {
  score: number;
  assessment: string;
  red_flags: string[];
};

/** How obviously the résumé reads as intentionally force-tailored to the JD. */
export type ForceTailoringReport = {
  /** 0-100; higher = looks MORE force-tailored to the JD (a red flag), lower = reads naturally. */
  score: number;
  assessment: string;
  signals: string[];
};

export type MatchScoreSummary = {
  overall: number;
  breakdown: {
    experience_level: number;
    relevant_experience: number;
    core_skills: number;
    industry_experience: number;
  };
  keyword_matches: KeywordMatch[];
  credibility: CredibilityReport;
  force_tailoring: ForceTailoringReport;
  strengths: string[];
  gaps: string[];
  summary: string;
  llm: { provider: LlmProvider; model: string };
  computed_at: string;
};

export type UserRole = "admin" | "user" | "logger" | "manual_logger";

export type UserPreferences = {
  ui_theme?: AppUiTheme;
  default_resume_theme?: string;
  /** Per-function model tier choices. Unset functions use the default tier. */
  llm_tiers?: Partial<Record<LlmFunc, LlmTier>>;
};

export type AuthUser = {
  id: string;
  email: string;
  role: UserRole;
  created_at: string;
  profile_ids: string[];
  preferences?: UserPreferences;
};

export type LlmProvider = "openrouter" | "openai" | "deepseek" | "gemini";

/** Per-user settings for the Tryvify browser extension. */
export type EnpplifyFeatureFlags = {
  password_autofill: boolean;
  combobox_fill: boolean;
  attach_cover_letter: boolean;
  ai_fill_remaining: boolean;
  drop_to_upload: boolean;
  gen_resume_default: boolean;
  gen_cover_letter_default: boolean;
  check_resume_default: boolean;
  manual_company_role: boolean;
};

export type EnpplifyUserSettings = {
  flags: EnpplifyFeatureFlags;
  autofill_password?: string;
  /** Original filename of the uploaded base résumé, per profile id. */
  base_resume_names?: Record<string, string>;
  /** Per-profile default for the extension's "Use base resume" toggle. */
  base_resume_default?: Record<string, boolean>;
};

/** A reusable answer saved for a profile (served Without-AI on every app). */
export type ProfileAnswer = {
  question: string;
  answer: string;
  updated_at: string;
};

/**
 * A free-text answering policy for a profile — a directive the AI applies when
 * filling forms / answering questions (e.g. how to derive a salary figure),
 * rather than a fixed answer. Injected into the fill + Q&A prompts.
 */
export type AnswerPolicy = {
  id: string;
  text: string;
  enabled: boolean;
  updated_at: string;
};

/** A concrete provider + model pair (one of the two admin-defined tiers). */
export type LlmModelConfig = {
  provider: LlmProvider;
  model: string;
};

/** The whole app runs on two models: a cheap `light` and a strong `heavy`. */
export type LlmTier = "light" | "heavy";

/** User-facing LLM functions, each assigned a tier in My settings. */
export type LlmFunc = "resume" | "coverLetter" | "answers" | "matchScore";

export type AppUiTheme = "light" | "dark";

export type AppSettings = {
  ui_theme: AppUiTheme;
  default_output_path: string;
  /**
   * Resolved absolute form of `default_output_path` (server-computed against
   * the server's project root). Read-only for display / Copy-path — never
   * sent back on save, the portable relative value is what persists.
   */
  default_output_path_abs?: string;
  default_theme: string;
  default_theme_by_profile: Record<string, string>;
  /** The two admin-defined models the whole app runs on. */
  llm_light: LlmModelConfig;
  llm_heavy: LlmModelConfig;
  /** Optional admin overrides pinning a specific model to the extraction / generation step (unset = use the step's tier). */
  llm_extraction?: LlmModelConfig | null;
  llm_generation?: LlmModelConfig | null;
};

export type Prompts = {
  extraction: string;
  resume: string;
  coverLetter: string;
  qa: string;
  matchScore: string;
};

export type PromptKey = keyof Prompts;

/** Which named variant is active per field, and all variant names on disk per field. */
export type PromptMeta = {
  activeByKey: Record<PromptKey, string>;
  variantsByKey: Record<PromptKey, string[]>;
};

// ── Bullets-experiment harness (admin Playground) ──────────────────────────

export type KExtraction = {
  signal_quality: "high" | "medium" | "low" | "laundry_list";
  clearance_required: boolean;
  clearance_level: "active" | "ability_to_obtain" | "not_required";
  primary_domain: string;
  domain_breakdown: Record<string, number>;
  K1: { hard: Record<string, string[]>; soft: string[] };
  K2: (string | string[])[];
  competency_signals: { category: string; raw: string }[];
};

export type SelectedStack = {
  stack: string;
  resolvedKey: string;
  aliasUsed: boolean;
  domain: string;
  tier: 1 | 2;
  weight: number;
  linesRequested: number;
  bullets: string[];
};

export type CompanySelection = {
  company: string;
  project?: string;
  stacks: SelectedStack[];
  preInjectionBullets: string[];
  finalBullets: string[];
  k2Placed: string[];
  k2Skipped: string[];
  injectionNote?: string;
};

type TokenUsage = { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };

export type ResumeSection = {
  company: string;
  title: string;
  startDate: string;
  endDate: string;
  tailored: boolean;
  bullets: string[];
  source: "tailored" | "tailored_fallback" | "as_is";
  note?: string;
};

/** A profile's bullet groups, flattened for the Profiles UI (counts + picker). */
export type ProfileBulletsView = {
  has_bullets: boolean;
  totals: { companies: number; stacks: number; bullets: number };
  companies: {
    company: string;
    project?: string;
    stacks: { stack: string; domain: string; tier: 1 | 2; count: number; bullets: string[] }[];
  }[];
};

export type BulletExperimentResult = {
  profileId: string;
  signal_quality: KExtraction["signal_quality"];
  clearance_required: boolean;
  clearance_level: string;
  primary_domain: string;
  domain_breakdown: Record<string, number>;
  extraction: KExtraction;
  companies: CompanySelection[];
  resume: ResumeSection[];
  gaps: { domain: string; stack: string }[];
  warnings: string[];
  timings: { extraction_ms: number; injection_ms: number; total_ms: number };
  usage: { extraction?: TokenUsage; injection_calls: { company: string; usage?: TokenUsage }[] };
  models: { extraction: string; injection: string };
};

/* ---------- Schedule tab (mirrors server scheduleBuild.ts) ---------- */

/** ask: they asked you to book a time (your move). pending: waiting on them. */
export type SchedRoundState = "none" | "ask" | "pending" | "sched" | "wait" | "done" | "failed" | "skipped";
/** What a calendar app shows for a booked meeting (server types.ts MeetingInfo), plus the email it came from. */
export type MeetingInfo = {
  link?: string; platform?: string; meeting_id?: string; passcode?: string; phone?: string;
  location?: string; organizer?: string; attendees?: string[]; permalink?: string;
};
/** One hand change to a schedule row (server scheduleStore HistoryEntry). */
export type SchedHistory = { seq: number; at: string; by: string; what: string };
export type SchedRound = {
  state: SchedRoundState; date: string; time: string; source: string; at?: string; why?: "reschedule" | "confirm";
  mins?: number; meet?: MeetingInfo; with?: string;
};
/** An assessment / take-home waiting on you (not an interview round). */
export type SchedTask = { kind: "assessment"; asked: string; at: string; email_id: string; due?: string };

export type ScheduleEmail = { id: string; received_at: string; kind: string; subject: string; permalink: string };

export type ScheduleRow = {
  id: string;
  person: string;
  person_label: string;
  /** "HM", "RK": the badge on each interview. */
  person_initials?: string;
  /** The person's own colour, 0-5, the same everywhere. */
  person_hue?: number;
  company: string;
  role: string;
  contact: string;
  applied: string;
  application_id: string | null;
  rounds: SchedRound[];
  offer: boolean;
  closed: string | null;
  auto_closed?: boolean;
  removed?: boolean;
  task?: SchedTask | null;
  note: string;
  last_activity: string;
  from_sheet: boolean;
  emails: ScheduleEmail[];
  /** What each email did to the row, oldest first (server scheduleBuild RowChange). */
  changes?: { at: string; what: RowChangeKind; round?: number }[];
};

export type RowChangeKind = "new" | "booked" | "time" | "cancelled" | "rejected" | "offer" | "advanced" | "email";

export type SchedulePerson = { key: string; label: string; initials?: string; hue?: number; count?: number };

export type ScheduleResponse = {
  today: string;
  /** When this person last marked the schedule seen: later changes show as New. */
  seen_at: string;
  /** Rows marked seen one at a time (row id → when); later changes still show as New. */
  row_seen?: Record<string, string>;
  rounds: string[];
  rows: ScheduleRow[];
  people: SchedulePerson[];
  all_people: SchedulePerson[];
  unplaced: number;
};

/* ---- Progress page (GET /api/progress; server/src/progressBuild.ts) ---- */
export type ProgressStage = 0 | 1 | 2 | 3 | 4 | 5;
export type ProgressOutcome = "offer" | "rejected" | "withdrew" | "no_response" | "closed" | "active";
export type ProgressProcess = {
  id: string;
  person: string;
  company: string;
  role: string;
  start: string;
  linked: boolean;
  lag: number | null;
  stage: ProgressStage;
  outcome: ProgressOutcome;
  held_rounds: number;
};
export type ProgressPerson = { key: string; label: string; initials: string; hue: number; tracking_since: string; emails_since: string };
export type ProgressResponse = {
  today: string;
  people: ProgressPerson[];
  resumes: { p: string; d: string; n: number }[];
  processes: ProgressProcess[];
  rejections: { p: string; d: string; company: string }[];
  untracked: { label: string; resumes: number }[];
};
