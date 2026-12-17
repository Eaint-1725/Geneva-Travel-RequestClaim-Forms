// Sends a Travel Request / Travel Claim submission email -- shared by both submit routes.
//
// New submissions: a normal new email, exactly as before.
// Updated submissions: first look in GRAPH_SENDER's Sent Items for the earlier email of the SAME
// submission and send the update as a reply to it, so HR sees both in one conversation. If no
// earlier email is found, or the search or the reply draft fails, fall back to the normal
// [UPDATED] email. The search, draft and uploads share one 20 s limit. Never send twice: once the reply's /send has been called, its outcome decides
// everything -- a failed or unclear send is reported as a failure and nothing else is sent.

import {
  GRAPH_BASE,
  GraphHttpError,
  attachFileToMessage,
  deleteMessageQuietly,
  getGraphAccessToken,
  sendDraftMessage,
  sendNewEmailWithAttachments,
  withTimeout,
  type GraphEmailAttachmentBuffer,
  type NewEmailTimings,
} from "./graph";

// Short on purpose: the reply is a nice-to-have, so a slow Graph search or draft must fall back
// to the normal email quickly instead of making Submit slow.
const SEARCH_TIMEOUT_MS = 5_000;
const DRAFT_TIMEOUT_MS = 8_000;
// Total limit for the search, the reply draft and its uploads together. When it runs out, any
// upload in progress is stopped and the normal [UPDATED] email is sent. It leaves at least 40 s of
// the routes' 60 s for the normal email. It never applies once the reply's send has started.
const REPLY_TIME_LIMIT_MS = 20_000;
// Deleting an unused draft happens after the normal email, and must stay short.
const CLEANUP_TIMEOUT_MS = 3_000;
const MAX_CANDIDATES = 25;

const AIR_PREFIX = "\u2708\uFE0F";

export interface SubmissionEmailParams {
  /** "Team - Name - TR|TC - Month Year - Submission N" (buildSubmissionLabel). */
  label: string;
  isUpdated: boolean;
  /** The normal subject ([UPDATED] and airplane rules already applied) -- used for new emails. */
  subject: string;
  bodyText: string;
  /** Any trip row has Mode of Travel = Air (hasAirTravel). Shown as a line in reply bodies, because
   * a reply keeps the earlier subject and its airplane may be out of date. */
  hasAir: boolean;
  /** To and Reply-To for the normal new email -- passed through unchanged from the route. */
  to: string[];
  replyTo: string;
  hrRecipient: string;
  /** The traveller's email; may be empty (then no reply is attempted). */
  travellerEmail: string;
  attachments: GraphEmailAttachmentBuffer[];
  /** For tests; defaults to now. */
  now?: Date;
  /** For tests; defaults to REPLY_TIME_LIMIT_MS (20 s). */
  replyTimeLimitMs?: number;
}

export type SubmissionEmailResult =
  | { mode: "reply" }
  | { mode: "new"; reason: "not-updated" | "no-traveller-email" | "no-match" | "search-failed" | "draft-failed" | "time-limit" };

/** The thrown error when the reply's /send failed or its outcome is unclear. No other email is
 * sent in that case (it might have gone out), so the route reports a failure and keeps the files. */
export class ReplySendError extends Error {
  readonly unclear: boolean;
  constructor(message: string, unclear: boolean) {
    super(message);
    this.unclear = unclear;
    this.name = "ReplySendError";
  }
}

/** Removes any leading "RE:", airplane emoji and "[UPDATED]" (in any order, repeated). */
export function stripSubjectPrefixes(subject: string): string {
  let s = subject.trim();
  for (;;) {
    const next = s
      .replace(/^re:\s*/i, "")
      .replace(/^\u2708\uFE0F?\s*/, "")
      .replace(/^\[UPDATED\]\s*/, "");
    if (next === s) return s;
    s = next;
  }
}

interface GraphAddress {
  emailAddress?: { address?: string };
}

export interface SentMessage {
  id: string;
  subject?: string;
  sentDateTime?: string;
  toRecipients?: GraphAddress[];
  replyTo?: GraphAddress[];
}

const lower = (s: string | undefined) => (s ?? "").trim().toLowerCase();

/** True only when the email is the same submission: sent to HR_RECIPIENT, Reply-To is the
 * traveller (case ignored), and the subject without prefixes equals the label exactly -- so
 * "Submission 1" never matches "Submission 10", and TR never matches TC. */
export function isSameSubmission(msg: SentMessage, label: string, hrRecipient: string, travellerEmail: string): boolean {
  if (!msg.subject || !lower(travellerEmail)) return false;
  const toHr = (msg.toRecipients ?? []).some((r) => lower(r.emailAddress?.address) === lower(hrRecipient));
  const replyToTraveller = (msg.replyTo ?? []).some((r) => lower(r.emailAddress?.address) === lower(travellerEmail));
  return toHr && replyToTraveller && stripSubjectPrefixes(msg.subject) === label;
}

/** Every subject the earlier email can have: the label with or without "RE: ", the airplane and
 * "[UPDATED]". Used to narrow the search; isSameSubmission() still checks each result exactly. */
export function candidateSubjects(label: string): string[] {
  const out: string[] = [];
  for (const re of ["", "RE: "]) for (const air of ["", `${AIR_PREFIX} `]) for (const upd of ["", "[UPDATED] "]) out.push(`${re}${air}${upd}${label}`);
  return out;
}

function odataString(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

async function findEarlierEmail(token: string, sender: string, p: SubmissionEmailParams, limit: AbortSignal): Promise<SentMessage | null> {
  const subjects = candidateSubjects(p.label).map((s) => `subject eq ${odataString(s)}`).join(" or ");
  const query = new URLSearchParams({
    // sentDateTime comes first in the filter because it is also the $orderby property (Graph rule).
    $filter: `sentDateTime ge 2000-01-01T00:00:00Z and (${subjects})`,
    $orderby: "sentDateTime desc",
    $top: String(MAX_CANDIDATES),
    $select: "id,subject,sentDateTime,toRecipients,replyTo",
  });
  const res = await fetch(`${GRAPH_BASE}/users/${encodeURIComponent(sender)}/mailFolders/sentitems/messages?${query}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: withTimeout(SEARCH_TIMEOUT_MS, limit),
  });
  console.log(`[graph:searchSent] status=${res.status} ok=${res.ok}`);
  if (!res.ok) throw new GraphHttpError(`Graph search failed (${res.status})`, res.status);
  const data = (await res.json()) as { value?: SentMessage[] };
  const matches = (data.value ?? []).filter((m) => isSameSubmission(m, p.label, p.hrRecipient, p.travellerEmail));
  matches.sort((a, b) => Date.parse(b.sentDateTime ?? "") - Date.parse(a.sentDateTime ?? ""));
  console.log(`[graph:searchSent] candidates=${data.value?.length ?? 0} matches=${matches.length}`);
  return matches[0] ?? null;
}

/** "17 December 2026, 11:56" in Myanmar time (Asia/Yangon, UTC+6:30). */
export function formatMyanmarDateTime(d: Date): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Yangon", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(d).map((x) => [x.type, x.value]),
  );
  return `${parts.day} ${parts.month} ${parts.year}, ${parts.hour}:${parts.minute}`;
}

export function buildReplyBody(bodyText: string, now: Date, hasAir: boolean): string {
  const air = hasAir ? `Air travel: Yes ${AIR_PREFIX}` : "Air travel: No";
  return `UPDATED - ${formatMyanmarDateTime(now)} (Myanmar time). Please use this version.\n${air}\n\n${bodyText}`;
}

/** Keeps the earlier email's subject as a normal reply ("RE: " once, never "RE: RE: "). */
export function replySubject(earlierSubject: string): string {
  return /^re:\s/i.test(earlierSubject) ? earlierSubject : `RE: ${earlierSubject}`;
}

function graphJson(token: string, method: string, url: string, body: unknown, limit: AbortSignal): Promise<Response> {
  return fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: withTimeout(DRAFT_TIMEOUT_MS, limit),
  });
}

/** Timings in ms for the log line; -1 = that step did not run. */
interface Timings {
  searchMs: number;
  replyDraftMs: number;
  replyUploadMs: number;
  replySendMs: number;
  newEmail: NewEmailTimings;
}

type DraftResult = { ok: true; draftId: string } | { ok: false; leftoverDraftId: string | null };

/** Creates and fills the reply draft. Nothing is sent here. On failure (or when the time limit
 * stops it, including an upload in progress) it returns the half-made draft's id, so the caller
 * can delete it AFTER the normal email has gone out. */
async function prepareReplyDraft(
  token: string, sender: string, earlier: SentMessage, p: SubmissionEmailParams, to: string[], limit: AbortSignal, t: Timings,
): Promise<DraftResult> {
  const base = `${GRAPH_BASE}/users/${encodeURIComponent(sender)}/messages`;
  let draftId: string | null = null;
  let start = Date.now();
  let uploading = false;
  try {
    const created = await graphJson(token, "POST", `${base}/${encodeURIComponent(earlier.id)}/createReply`, {}, limit);
    console.log(`[graph:createReply] status=${created.status} ok=${created.ok}`);
    if (!created.ok) throw new GraphHttpError(`createReply failed (${created.status})`, created.status);
    draftId = ((await created.json()) as { id: string }).id;

    // Replacing the body drops the quoted old email; To and Reply-To are set explicitly.
    const patched = await graphJson(token, "PATCH", `${base}/${encodeURIComponent(draftId)}`, {
      subject: replySubject(earlier.subject ?? p.subject),
      body: { contentType: "Text", content: buildReplyBody(p.bodyText, p.now ?? new Date(), p.hasAir) },
      toRecipients: to.map((address) => ({ emailAddress: { address } })),
      ccRecipients: [],
      bccRecipients: [],
      replyTo: [{ emailAddress: { address: p.travellerEmail } }],
    }, limit);
    console.log(`[graph:patchReply] status=${patched.status} ok=${patched.ok}`);
    if (!patched.ok) throw new GraphHttpError(`patch reply failed (${patched.status})`, patched.status);
    t.replyDraftMs = Date.now() - start;

    start = Date.now();
    uploading = true;
    for (const [i, file] of p.attachments.entries()) await attachFileToMessage(token, sender, draftId, file, i + 1, limit);
    t.replyUploadMs = Date.now() - start;
    return { ok: true, draftId };
  } catch (e) {
    if (uploading) t.replyUploadMs = Date.now() - start;
    else t.replyDraftMs = Date.now() - start;
    const why = limit.aborted ? "time limit" : e instanceof Error ? e.name : "unknown";
    console.warn(`[graph:replyDraft] stopped (${why}) during ${uploading ? "upload" : "draft"}, falling back to a new email`);
    return { ok: false, leftoverDraftId: draftId };
  }
}

function requireSender(): string {
  const sender = process.env.GRAPH_SENDER;
  if (!sender) throw new Error("Missing required environment variable: GRAPH_SENDER");
  return sender;
}

type NewReason = Extract<SubmissionEmailResult, { mode: "new" }>["reason"];

export async function sendSubmissionEmail(p: SubmissionEmailParams): Promise<SubmissionEmailResult> {
  const sender = requireSender();
  const token = await getGraphAccessToken();
  const traveller = p.travellerEmail.trim();
  const started = Date.now();
  const t: Timings = { searchMs: -1, replyDraftMs: -1, replyUploadMs: -1, replySendMs: -1, newEmail: { draftMs: -1, uploadMs: -1, sendMs: -1 } };
  let outcome = "failed";

  // One line per submission so the real times can be checked on Preview. No names, email
  // addresses or subjects: only the mode, the reason, sizes and durations.
  const logTimings = () => {
    const bytes = p.attachments.reduce((n, a) => n + a.content.byteLength, 0);
    const ms = (n: number) => (n < 0 ? "-" : `${n}ms`);
    console.log(
      `[submission-email:timing] outcome=${outcome} files=${p.attachments.length} mb=${(bytes / 1024 / 1024).toFixed(2)}` +
        ` search=${ms(t.searchMs)} replyDraft=${ms(t.replyDraftMs)} replyUpload=${ms(t.replyUploadMs)} replySend=${ms(t.replySendMs)}` +
        ` newDraft=${ms(t.newEmail.draftMs)} newUpload=${ms(t.newEmail.uploadMs)} newSend=${ms(t.newEmail.sendMs)} total=${Date.now() - started}ms`,
    );
  };

  const sendNew = async (reason: NewReason, leftoverDraftId: string | null = null): Promise<SubmissionEmailResult> => {
    outcome = `new-failed:${reason}`;
    try {
      // Exactly the email the routes sent before this feature.
      await sendNewEmailWithAttachments(token, sender, { subject: p.subject, bodyText: p.bodyText, to: p.to, replyTo: p.replyTo, attachments: p.attachments }, t.newEmail);
      outcome = `new:${reason}`;
      console.log(`[submission-email] mode=new reason=${reason}`);
      return { mode: "new", reason };
    } finally {
      // Cleanup never delays the normal email: it runs only after the send, with a short timeout.
      if (leftoverDraftId) await deleteMessageQuietly(token, sender, leftoverDraftId, CLEANUP_TIMEOUT_MS);
    }
  };

  try {
    if (!p.isUpdated) return await sendNew("not-updated");
    if (!traveller) return await sendNew("no-traveller-email");

    // One total time limit for the search, the reply draft and its uploads.
    const limit = AbortSignal.timeout(p.replyTimeLimitMs ?? REPLY_TIME_LIMIT_MS);
    let earlier: SentMessage | null;
    let start = Date.now();
    try {
      earlier = await findEarlierEmail(token, sender, { ...p, travellerEmail: traveller }, limit);
    } catch (e) {
      t.searchMs = Date.now() - start;
      console.warn(`[submission-email] search stopped (${limit.aborted ? "time limit" : e instanceof Error ? e.name : "unknown"})`);
      return await sendNew(limit.aborted ? "time-limit" : "search-failed");
    }
    t.searchMs = Date.now() - start;
    if (!earlier) return await sendNew("no-match");

    // The reply goes to HR_RECIPIENT and the traveller only.
    const draft = await prepareReplyDraft(token, sender, earlier, { ...p, travellerEmail: traveller }, [p.hrRecipient, traveller], limit, t);
    if (!draft.ok) return await sendNew(limit.aborted ? "time-limit" : "draft-failed", draft.leftoverDraftId);
    // The limit ran out after the last upload but before the send: still the normal email.
    if (limit.aborted) return await sendNew("time-limit", draft.draftId);

    // From here on, never send anything else: the reply may already be on its way. The time
    // limit no longer applies; the send has only its own request timeout.
    start = Date.now();
    try {
      await sendDraftMessage(token, sender, draft.draftId);
    } catch (e) {
      t.replySendMs = Date.now() - start;
      const definite = e instanceof GraphHttpError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
      outcome = definite ? "reply-rejected" : "reply-unclear";
      if (definite) await deleteMessageQuietly(token, sender, draft.draftId, CLEANUP_TIMEOUT_MS); // definitely not sent -> unused draft
      console.error(`[submission-email] reply send failed definite=${definite}`);
      throw new ReplySendError(`Reply send failed${definite ? "" : " (outcome unclear)"}`, !definite);
    }
    t.replySendMs = Date.now() - start;
    outcome = "reply";
    console.log("[submission-email] mode=reply");
    return { mode: "reply" };
  } finally {
    logTimings();
  }
}
