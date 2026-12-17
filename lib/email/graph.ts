// Sends mail through Microsoft Graph (app-only, client-credentials flow) as the HR mailbox.
// No SMTP and no third-party email API -- the app registration + client secret carry the auth.

import { graphErrorDetail } from "@/lib/safe-log";

const FETCH_TIMEOUT_MS = 10_000;

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

/** A Graph call that got an HTTP response with a non-2xx status -- `status` lets callers tell a
 * definite rejection (4xx) from an unclear outcome (5xx, 408, 429). A timeout or network error is
 * never a GraphHttpError, so it always reads as unclear. */
export class GraphHttpError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
    this.name = "GraphHttpError";
  }
}

interface GraphTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
}

export async function getGraphAccessToken(): Promise<string> {
  const tenantId = requireEnv("GRAPH_TENANT_ID");
  const clientId = requireEnv("GRAPH_CLIENT_ID");
  const clientSecret = requireEnv("GRAPH_CLIENT_SECRET");

  const res = await fetch(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      scope: "https://graph.microsoft.com/.default",
      grant_type: "client_credentials",
    }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  console.log(`[graph:token] status=${res.status} ok=${res.ok}`);

  if (!res.ok) {
    throw new Error(`Graph token request failed (${res.status}): ${await graphErrorDetail(res)}`);
  }

  // Unlike sendMail, the token endpoint always returns a JSON body on 200 -- but guard the
  // parse anyway so a malformed response reads as a clear "token" failure, not a mystery throw.
  let data: GraphTokenResponse;
  try {
    data = (await res.json()) as GraphTokenResponse;
  } catch (e) {
    throw new Error(`Graph token response wasn't valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  return data.access_token;
}

export interface GraphEmailAttachment {
  name: string;
  contentType: string;
  contentBytes: string; // base64
}

export interface SendGraphEmailParams {
  subject: string;
  bodyText: string;
  /** One or more primary recipients (e.g. HR + the traveller) -- all go in To, never CC/BCC. */
  to: string | string[];
  replyTo: string;
  attachment: GraphEmailAttachment;
}

export async function sendGraphEmail(params: SendGraphEmailParams): Promise<void> {
  const sender = requireEnv("GRAPH_SENDER");
  const accessToken = await getGraphAccessToken();

  const toAddresses = Array.isArray(params.to) ? params.to : [params.to];

  const res = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(sender)}/sendMail`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      message: {
        subject: params.subject,
        body: { contentType: "Text", content: params.bodyText },
        toRecipients: toAddresses.map((address) => ({ emailAddress: { address } })),
        replyTo: [{ emailAddress: { address: params.replyTo } }],
        attachments: [
          {
            "@odata.type": "#microsoft.graph.fileAttachment",
            name: params.attachment.name,
            contentType: params.attachment.contentType,
            contentBytes: params.attachment.contentBytes,
          },
        ],
      },
      saveToSentItems: true,
    }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  // sendMail returns 202 Accepted with an EMPTY body on success -- status is the only signal.
  // Never call res.json()/res.text() here on the success path: reading an empty body is safe,
  // but there is nothing useful in it, and doing so on the error path only is intentional.
  console.log(`[graph:sendMail] status=${res.status} ok=${res.ok}`);

  if (!res.ok) {
    throw new Error(`Graph sendMail failed (${res.status}): ${await graphErrorDetail(res)}`);
  }
}

// --- Multi-attachment send (Travel Claim + Travel Request) -------------------------------
//
// sendGraphEmail above is untouched and stays the single-attachment code path. Both Travel
// Claim (claim Excel + several uploaded documents) and Travel Request (request Excel + Approval
// Attachments) need to send more than one attachment, and Graph's one-shot sendMail only
// reliably takes attachments under ~3MB inline as base64 in the same request -- anything larger
// needs its own upload session, which requires an existing message. So this creates a draft
// message, attaches each file (small ones in one call, large ones via a chunked upload
// session), then sends the draft. New exports only -- nothing above changes.

export const GRAPH_BASE = "https://graph.microsoft.com/v1.0";
const SIMPLE_ATTACHMENT_MAX_BYTES = 3 * 1024 * 1024; // Graph: attachments >= this need an upload session
const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024; // Graph recommends keeping each PUT chunk <= 4MB

/** A signal that aborts after timeoutMs, or earlier when `outer` aborts (e.g. the reply's total
 * time limit). Uses AbortSignal.any (Node 20.3+, no listener build-up on `outer`); the hand-made
 * fallback is only for older runtimes. */
export function withTimeout(timeoutMs: number, outer?: AbortSignal): AbortSignal {
  const own = AbortSignal.timeout(timeoutMs);
  if (!outer) return own;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([outer, own]);
  const c = new AbortController();
  const abort = (s: AbortSignal) => () => c.abort(s.reason);
  if (outer.aborted) c.abort(outer.reason);
  else if (own.aborted) c.abort(own.reason);
  else {
    outer.addEventListener("abort", abort(outer), { once: true });
    own.addEventListener("abort", abort(own), { once: true });
  }
  return c.signal;
}

export interface GraphEmailAttachmentBuffer {
  name: string;
  contentType: string;
  content: Buffer;
}

export interface SendGraphEmailWithAttachmentsParams {
  subject: string;
  bodyText: string;
  /** One or more primary recipients (e.g. HR + the traveller) -- all go in To, never CC/BCC. */
  to: string | string[];
  replyTo: string;
  attachments: GraphEmailAttachmentBuffer[];
}

async function createDraftMessage(
  accessToken: string,
  sender: string,
  params: Pick<SendGraphEmailWithAttachmentsParams, "subject" | "bodyText" | "to" | "replyTo">,
): Promise<string> {
  const toAddresses = Array.isArray(params.to) ? params.to : [params.to];
  const res = await fetch(`${GRAPH_BASE}/users/${encodeURIComponent(sender)}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      subject: params.subject,
      body: { contentType: "Text", content: params.bodyText },
      toRecipients: toAddresses.map((address) => ({ emailAddress: { address } })),
      replyTo: [{ emailAddress: { address: params.replyTo } }],
    }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  console.log(`[graph:createDraft] status=${res.status} ok=${res.ok}`);
  if (!res.ok) throw new Error(`Graph create draft failed (${res.status}): ${await graphErrorDetail(res)}`);
  const data = (await res.json()) as { id: string };
  return data.id;
}

async function attachSmallFile(
  accessToken: string,
  sender: string,
  messageId: string,
  file: GraphEmailAttachmentBuffer,
  fileNo: number,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(
    `${GRAPH_BASE}/users/${encodeURIComponent(sender)}/messages/${encodeURIComponent(messageId)}/attachments`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        "@odata.type": "#microsoft.graph.fileAttachment",
        name: file.name,
        contentType: file.contentType,
        contentBytes: file.content.toString("base64"),
      }),
      signal: withTimeout(FETCH_TIMEOUT_MS, signal),
    },
  );
  console.log(`[graph:attachSmall] file=${fileNo} bytes=${file.content.byteLength} status=${res.status} ok=${res.ok}`);
  if (!res.ok) throw new Error(`Graph attach file ${fileNo} (${file.content.byteLength} bytes) failed (${res.status}): ${await graphErrorDetail(res)}`);
}

async function attachLargeFile(
  accessToken: string,
  sender: string,
  messageId: string,
  file: GraphEmailAttachmentBuffer,
  fileNo: number,
  signal?: AbortSignal,
): Promise<void> {
  const sessionRes = await fetch(
    `${GRAPH_BASE}/users/${encodeURIComponent(sender)}/messages/${encodeURIComponent(messageId)}/attachments/createUploadSession`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        AttachmentItem: {
          attachmentType: "file",
          name: file.name,
          contentType: file.contentType,
          size: file.content.byteLength,
        },
      }),
      signal: withTimeout(FETCH_TIMEOUT_MS, signal),
    },
  );
  console.log(`[graph:uploadSession] file=${fileNo} bytes=${file.content.byteLength} status=${sessionRes.status} ok=${sessionRes.ok}`);
  if (!sessionRes.ok) {
    throw new Error(`Graph create upload session for file ${fileNo} (${file.content.byteLength} bytes) failed (${sessionRes.status}): ${await graphErrorDetail(sessionRes)}`);
  }
  const { uploadUrl } = (await sessionRes.json()) as { uploadUrl: string };

  const total = file.content.byteLength;
  for (let start = 0; start < total; start += UPLOAD_CHUNK_BYTES) {
    const end = Math.min(start + UPLOAD_CHUNK_BYTES, total);
    const chunk = file.content.subarray(start, end);
    // Buffer is typed as Uint8Array<ArrayBufferLike>; BodyInit wants Uint8Array<ArrayBuffer>.
    // fetch accepts a plain ArrayBuffer directly, sidestepping the mismatch.
    const chunkBuffer = chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength) as ArrayBuffer;
    // uploadUrl is pre-authenticated (Graph docs: don't send an Authorization header here).
    const putRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(chunk.byteLength),
        "Content-Range": `bytes ${start}-${end - 1}/${total}`,
      },
      body: chunkBuffer,
      signal: withTimeout(FETCH_TIMEOUT_MS, signal),
    });
    if (!putRes.ok) {
      throw new Error(`Graph upload chunk for file ${fileNo} (bytes ${start}-${end - 1} of ${total}) failed (${putRes.status}): ${await graphErrorDetail(putRes)}`);
    }
  }
}

export async function sendDraftMessage(accessToken: string, sender: string, messageId: string): Promise<void> {
  const res = await fetch(
    `${GRAPH_BASE}/users/${encodeURIComponent(sender)}/messages/${encodeURIComponent(messageId)}/send`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    },
  );
  // Same discipline as sendGraphEmail: /send returns 202 with an empty body on success --
  // status is the only signal, never parse a body on this path.
  console.log(`[graph:send] status=${res.status} ok=${res.ok}`);
  if (!res.ok) throw new GraphHttpError(`Graph send failed (${res.status}): ${await graphErrorDetail(res)}`, res.status);
}

/** Attaches one file to an existing message (draft): inline when small, upload session when large.
 * `fileNo` (1-based) is what the logs show -- never the file name, which can contain the
 * traveller's name. `signal` (optional) stops the upload, including a request in progress. */
export async function attachFileToMessage(
  accessToken: string,
  sender: string,
  messageId: string,
  file: GraphEmailAttachmentBuffer,
  fileNo: number,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (file.content.byteLength < SIMPLE_ATTACHMENT_MAX_BYTES) {
    await attachSmallFile(accessToken, sender, messageId, file, fileNo, signal);
  } else {
    await attachLargeFile(accessToken, sender, messageId, file, fileNo, signal);
  }
}

/** Best-effort delete of a draft that will not be sent. Never throws -- a leftover draft is
 * harmless, and a cleanup failure must not change what the user is told. */
export async function deleteMessageQuietly(accessToken: string, sender: string, messageId: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<void> {
  try {
    const res = await fetch(`${GRAPH_BASE}/users/${encodeURIComponent(sender)}/messages/${encodeURIComponent(messageId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) console.log(`[graph:deleteDraft] status=${res.status} ok=true`);
    else console.warn(`[graph:deleteDraft] failed status=${res.status} (unused draft left in Drafts)`);
  } catch (e) {
    console.warn(`[graph:deleteDraft] failed error=${e instanceof Error ? e.name : "unknown"} (unused draft left in Drafts)`);
  }
}

/** How long each part of a normal send took, in ms. */
export interface NewEmailTimings {
  draftMs: number;
  uploadMs: number;
  sendMs: number;
}

/** The normal new-email send (draft, attachments, send), with a token the caller already has. */
export async function sendNewEmailWithAttachments(
  accessToken: string,
  sender: string,
  params: SendGraphEmailWithAttachmentsParams,
  timings?: NewEmailTimings,
): Promise<void> {
  let t = Date.now();
  const messageId = await createDraftMessage(accessToken, sender, params);
  if (timings) timings.draftMs = Date.now() - t;
  t = Date.now();
  for (const [i, file] of params.attachments.entries()) {
    await attachFileToMessage(accessToken, sender, messageId, file, i + 1);
  }
  if (timings) timings.uploadMs = Date.now() - t;
  t = Date.now();
  try {
    await sendDraftMessage(accessToken, sender, messageId);
  } finally {
    if (timings) timings.sendMs = Date.now() - t;
  }
}

export async function sendGraphEmailWithAttachments(params: SendGraphEmailWithAttachmentsParams): Promise<void> {
  const sender = requireEnv("GRAPH_SENDER");
  const accessToken = await getGraphAccessToken();
  await sendNewEmailWithAttachments(accessToken, sender, params);
}
