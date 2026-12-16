/**
 * TypeScript types matching openapi.yaml. Hand-written; small enough that
 * a generator would be heavier than the payoff. If you edit one, edit the
 * other — CI greps for divergence.
 */

export type Status = "open" | "triaged" | "resolved" | "declined";
export type Kind = "bug" | "feature";
export type Priority = "now" | "next" | "later";
export type Product = "PikPak" | "Seal" | "Placement" | "Internal";
export type App = "stoppages" | "fleet" | "report" | "placements" | "sealviewer" | "leaphq";
/** Contract v4: the conversation rows of a report's audit. */
export type AuditKind = "question" | "answer" | "note";

export interface TranscriptTurn {
  ts?: string;
  model?: string;
  userMessage?: string;
  assistantResponse?: string;
  toolCalls?: Array<{ name: string }>;
}

export interface BugCreate {
  title?: string;
  details: string;
  tags?: string[] | string;
  addedBy?: string;
  actorEmail?: string;
  /** Display name of the person filing, when not derivable from auth (backends 2.2.0). */
  actorName?: string;
  metaUrl?: string;
  metaUserAgent?: string;
  metaBuildSha?: string;
  /** data: URL or raw base64 image (PNG or JPEG). ≤ 5 MB decoded. */
  screenshot?: string;
  /** Why there is no screenshot (widget 1.6.0+), or why part of it may be missing (1.6.4+). ≤ 200 chars. */
  screenshotError?: string;
  /** Idempotency key (widget 1.6.0+, opt-in): the same on every retry of one report. ≤ 64 chars. */
  clientKey?: string;
  transcript?: TranscriptTurn[];
  /** Stored when given; derived from `tags` when not (contract v3). */
  kind?: Kind;
}

export interface BugSummary {
  id: string;
  title: string;
  tags: string[];
  status: Status;
  addedBy: string;
  actorEmail?: string;
  /** Display name of whoever filed it; "" when unknown (backends 2.2.0). */
  actorName?: string;
  addedAt: string;
  screenshot: boolean;
  /** Contract v3 (backends 3.0.0). A v2 record reads back with these null and `votes` 0. */
  kind?: Kind;
  /** Stamped by the proxy from the caller's identity. */
  app?: App | null;
  /** Derived from `app` (report-contract.json appProducts). */
  product?: Product | null;
  area?: string | null;
  priority?: Priority | null;
  /** An email. */
  owner?: string | null;
  parentId?: string | null;
  duplicateOf?: string | null;
  votes?: number;
  /** Whether the caller has voted (backends 3.3.0; the Python backend only). */
  myVote?: boolean;
  /** Contract v4 (backends 3.4.0; Python only). "reporter" from an ask until the answer or a close; null on a v3 record. */
  awaiting?: "reporter" | null;
  /** When the open question was asked; null when nothing is awaited. */
  awaitingSince?: string | null;
  /** The reporter's latest message no triager has marked read (POST /bugs/{id}/read clears it). */
  unread?: "answer" | "note" | null;
}

export interface AuditEntry {
  changedAt: string;
  changedBy?: string;
  /** Display name of changedBy; "" when unknown (backends 2.2.0). */
  changedByName?: string;
  fromStatus: Status | null;
  toStatus: Status;
  /** The text, on a question, answer or note row. */
  note?: string;
  /** Contract v4: "question" | "answer" | "note"; null on every other row (and on a v3 row). */
  kind?: AuditKind | null;
}

export interface Bug extends BugSummary {
  details: string;
  metaUrl?: string;
  metaUserAgent?: string;
  metaBuildSha?: string;
  transcript?: TranscriptTurn[] | null;
  /** GET /bugs/{id} only: the server can email the reporter and the report has an address (backends 2.2.0). */
  canNotify?: boolean;
  /** Whether the caller may triage: the app's `is_admin` answer (backends 3.3.0; the Python backend only). */
  canTriage?: boolean;
  /** PATCH with `notify` (backends 2.2.0) and POST /bugs/{id}/ask (3.4.0) responses only. */
  notified?: Notified;
  audit: AuditEntry[];
}

export interface Notified {
  ok: boolean;
  to: string;
  error?: string;
}

/** GET /bugs response body. `canTriage` is the app's `is_admin` answer for the caller (backends 3.3.0; Python only). */
export interface BugList {
  bugs: BugSummary[];
  canTriage?: boolean;
}

/** POST/DELETE /bugs/{id}/vote response (backends 3.0.0). */
export interface Voted {
  votes: number;
  voted: boolean;
}

/** POST /bugs 201 body. `app` is the app the report was filed under (backends 3.0.0). */
export interface BugCreated {
  id: string;
  app: App | null;
  /** The X-Leap-App a trusted app sent that lost to its token. */
  appIgnored?: string;
}

/** PATCH /bugs/{id} body. `notify` emails the reporter on a change to resolved/declined and needs `note`. */
export interface BugPatch {
  /** Required unless a triage field is sent (backends 3.0.0). */
  status?: Status;
  /** Triage fields (3.0.0); null or "" clears. `duplicateOf` also declines: note "duplicate of <id>". */
  area?: string | null;
  priority?: Priority | null;
  owner?: string | null;
  parentId?: string | null;
  duplicateOf?: string | null;
  /** ≤ 2000 chars; longer is a 400 (backends 3.6.1). */
  note?: string;
  changedBy?: string;
  changedByName?: string;
  notify?: boolean;
}

/** POST /bugs/{id}/ask body: an admin asks the reporter (backends 3.4.0). ≤ 2000 chars. */
export interface BugAsk {
  question: string;
}

/** POST /bugs/{id}/answer body: the reporter only (backends 3.4.0). ≤ 2000 chars. */
export interface BugAnswer {
  answer: string;
}

/** POST /bugs/{id}/note body: the reporter only, on their open report (backends 3.4.0). ≤ 2000 chars. */
export interface BugNote {
  note: string;
}

/** POST /bugs/{id}/read body (optional): the `changedAt` of the latest answer or note shown (backends 3.4.0). */
export interface BugRead {
  seen?: string;
}

export interface ApiError {
  error: string;
}
