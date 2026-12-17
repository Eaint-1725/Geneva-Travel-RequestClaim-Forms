// Sends a Travel Request / Travel Claim submission email -- shared by both submit routes.
//
// New submissions: a normal new email, exactly as before.
// Updated submissions: first look in GRAPH_SENDER's Sent Items for the earlier email of the SAME
// submission and send the update as a reply to it, so HR sees both in one conversation. If no
// earlier email is found, or the search or the reply draft fails, fall back to the normal
// [UPDATED] email. Never send twice: once the reply's /send has been called, its outcome decides
// everything -- a failed or unclear send is reported as a failure and nothing else is sent.

import {
  GRAPH_BASE,
  GraphHttpError,
  attachFileToMessage,
  deleteMessageQuietly,
  getGraphAccessToken,
  sendDraftMessage,
  sendNewEmailWithAttachments,
  type GraphEmailAttachmentBuffer,
} from "./graph";

// Short on purpose: the reply is a nice-to-have, so a slow Graph search or draft must fall back
// to the normal email quickly instead of making Submit slow.
const SEARCH_TIMEOUT_MS = 5_000;
const DRAFT_TIMEOUT_MS = 8_000;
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
}

export type SubmissionEmailResult =
  | { mode: "reply" }
  | { mode: "new"; reason: "not-updated" | "no-traveller-email" | "no-match" | "search-failed" | "draft-failed" };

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

async function findEarlierEmail(token: string, sender: string, p: SubmissionEmailParams): Promise<SentMessage | null> {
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
    signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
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

async function graphJson(token: string, method: string, url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(DRAFT_TIMEOUT_MS),
  });
}

/** Creates and fills the reply draft. Returns its id, or null if anything failed (any partly
 * made draft is deleted first). Nothing is sent here. */
async function prepareReplyDraft(token: string, sender: string, earlier: SentMessage, p: SubmissionEmailParams, to: string[]): Promise<string | null> {
  const base = `${GRAPH_BASE}/users/${encodeURIComponent(sender)}/messages`;
  let draftId: string | null = null;
  try {
    const created = await graphJson(token, "POST", `${base}/${encodeURIComponent(earlier.id)}/createReply`, {});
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
    });
    console.log(`[graph:patchReply] status=${patched.status} ok=${patched.ok}`);
    if (!patched.ok) throw new GraphHttpError(`patch reply failed (${patched.status})`, patched.status);

    for (const file of p.attachments) await attachFileToMessage(token, sender, draftId, file);
    return draftId;
  } catch (e) {
    console.warn(`[graph:replyDraft] failed, falling back to a new email: ${e instanceof Error ? e.message.split(":")[0] : "unknown"}`);
    if (draftId) await deleteMessageQuietly(token, sender, draftId);
    return null;
  }
}

function requireSender(): string {
  const sender = process.env.GRAPH_SENDER;
  if (!sender) throw new Error("Missing required environment variable: GRAPH_SENDER");
  return sender;
}

export async function sendSubmissionEmail(p: SubmissionEmailParams): Promise<SubmissionEmailResult> {
  const sender = requireSender();
  const token = await getGraphAccessToken();
  const traveller = p.travellerEmail.trim();
  const sendNew = async (reason: Extract<SubmissionEmailResult, { mode: "new" }>["reason"]): Promise<SubmissionEmailResult> => {
    // Exactly the email the routes sent before this feature.
    await sendNewEmailWithAttachments(token, sender, { subject: p.subject, bodyText: p.bodyText, to: p.to, replyTo: p.replyTo, attachments: p.attachments });
    console.log(`[submission-email] mode=new reason=${reason}`);
    return { mode: "new", reason };
  };

  if (!p.isUpdated) return sendNew("not-updated");
  if (!traveller) return sendNew("no-traveller-email");

  let earlier: SentMessage | null;
  try {
    earlier = await findEarlierEmail(token, sender, { ...p, travellerEmail: traveller });
  } catch (e) {
    console.warn(`[submission-email] search failed: ${e instanceof Error ? e.name : "unknown"}`);
    return sendNew("search-failed");
  }
  if (!earlier) return sendNew("no-match");

  // The reply goes to HR_RECIPIENT and the traveller only.
  const draftId = await prepareReplyDraft(token, sender, earlier, { ...p, travellerEmail: traveller }, [p.hrRecipient, traveller]);
  if (!draftId) return sendNew("draft-failed");

  // From here on, never send anything else: the reply may already be on its way.
  try {
    await sendDraftMessage(token, sender, draftId);
  } catch (e) {
    const definite = e instanceof GraphHttpError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
    if (definite) await deleteMessageQuietly(token, sender, draftId); // definitely not sent -> unused draft
    console.error(`[submission-email] reply send failed definite=${definite}`);
    throw new ReplySendError(`Reply send failed${definite ? "" : " (outcome unclear)"}`, !definite);
  }
  console.log("[submission-email] mode=reply");
  return { mode: "reply" };
}
