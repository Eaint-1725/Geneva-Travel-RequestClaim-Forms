import { NextRequest, NextResponse } from "next/server";
import { get } from "@vercel/blob";
import { buildTravelRequestWorkbook } from "@/lib/travel/export-workbook";
import { validateForm } from "@/lib/travel/validation";
import { addSubmission } from "@/lib/portal/submissions";
import { type GraphEmailAttachmentBuffer } from "@/lib/email/graph";
import { ReplySendError, sendSubmissionEmail } from "@/lib/email/submission-email";
import { formatMmk, ordinal, todayIso } from "@/lib/travel/format";
import { buildSubmissionEmailSubject, buildSubmissionFileName, buildSubmissionLabel, hasAirTravel } from "@/lib/travel/submission-naming";
import { isOverSubmissionLimit, oversizedFilesMessage, submissionTooLargeMessage, submissionTotalBytes } from "@/lib/travel/submission-size";
import { deleteRequestUploadBlobs } from "@/lib/travel/request-uploads-cleanup";
import { errorSummary } from "@/lib/safe-log";
import {
  SUBMISSION_NOTE_MAX_LENGTH,
  SUBMISSION_NUMBER_MAX,
  SUBMISSION_NUMBER_MIN,
  type SubmissionMeta,
  type TravelRequestForm,
} from "@/lib/travel/types";

export const runtime = "nodejs";
// Excel build + several Blob fetches + Graph draft/attach(es)/send can run well past Vercel's
// default 10s limit, especially with multiple large attachments -- raise the budget accordingly
// (matches app/api/travel/claim/submit/route.ts).
export const maxDuration = 60;

// Shown when an Updated reply's send outcome is unclear (see lib/email/submission-email.ts).
const UNCLEAR_SEND_MESSAGE =
  "We couldn't confirm that your update reached HR. Please check your inbox for the email before submitting again.";

const XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

interface SubmitRequestBody {
  form: TravelRequestForm;
  meta: SubmissionMeta;
}

/** True for anything but a well-formed { type, number, note } -- callers must have already
 * checked the "updated ⇒ non-empty note" rule client-side; this only guards shape/length/enum. */
function isInvalidMeta(meta: unknown): boolean {
  if (typeof meta !== "object" || meta === null) return true;
  const m = meta as Record<string, unknown>;
  if (m.type !== "new" && m.type !== "updated") return true;
  if (typeof m.number !== "number" || !Number.isInteger(m.number) || m.number < SUBMISSION_NUMBER_MIN || m.number > SUBMISSION_NUMBER_MAX) return true;
  if (typeof m.note !== "string" || m.note.length > SUBMISSION_NOTE_MAX_LENGTH) return true;
  if (m.type === "updated" && m.note.trim().length === 0) return true;
  return false;
}

/** Lines for the block shown above the traveller/summary details -- empty when a new request
 * has no note, so the body is byte-for-byte identical to today's when there's nothing to add. */
function buildNoteBlockLines(meta: SubmissionMeta): string[] {
  const note = meta.note.trim();
  if (meta.type === "updated") {
    return ["*** UPDATED REQUEST — this replaces a previous submission ***", `What changed: ${note}`, ""];
  }
  if (note) {
    return [`Note from traveller: ${note}`, ""];
  }
  return [];
}

function buildEmailBody(
  form: TravelRequestForm,
  meta: SubmissionMeta,
  grandTotalMmk: number,
  fileName: string,
): string {
  const lines = [
    ...buildNoteBlockLines(meta),
    `Traveller: ${form.header.name}`,
    `Position (Duty Station): ${form.header.position} (${form.header.dutyStation})`,
    `Team: ${form.header.team}`,
    `Month: ${form.header.month}`,
    `Submission date: ${form.header.submissionDate}`,
    `Submission: ${ordinal(meta.number as number)} (${meta.type === "updated" ? "Updated" : "New"})`,
    `Grand total: ${formatMmk(grandTotalMmk)} MMK`,
    "",
    `The completed travel request Excel and Approval Attachments are attached. Replies to this email go directly to the traveller (${form.header.email}).`,
    "",
    "Attached documents:",
    `- Travel Request: ${fileName}`,
    ...form.attachments.map((f) => `- Approval Attachment: ${f.name}`),
  ];

  return lines.join("\n");
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  let form: TravelRequestForm;
  let meta: SubmissionMeta;
  try {
    const body = (await req.json()) as Partial<SubmitRequestBody>;
    if (!body.form || isInvalidMeta(body.meta)) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }
    form = body.form;
    meta = body.meta as SubmissionMeta;
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  // Submission Date is never taken from the client -- it's always "today" on the server, so it
  // can't be stale, spoofed, or left blank by a form that no longer collects it (see Fix 1).
  form = { ...form, header: { ...form.header, submissionDate: todayIso() } };

  const { isValid, errors } = validateForm(form);
  if (!isValid) {
    return NextResponse.json({ error: "The request is missing required fields", errors }, { status: 400 });
  }

  // Built before the send so the slow-ish step (workbook generation) never lands after the
  // email is already on its way -- the send is the point past which a failure must not read
  // as "email failed" to the client.
  const { buffer, grandTotal } = await buildTravelRequestWorkbook(form);
  console.log("[travel-submit] step=excel ok");

  // 20 MB cap on Excel + every Approval Attachment (see lib/travel/submission-size.ts). First
  // check with the declared file sizes, before fetching anything; the real fetched bytes are
  // checked again below. Either way, an over-limit submission returns here: no email is sent and
  // no blob is deleted, so the traveller can remove/compress files and submit again.
  // The 4 MB per-file limit is enforced at selection and by the upload route; checked again here
  // (declared sizes now, real bytes after fetching) so an oversized file can never be emailed.
  const oversizedDeclared = oversizedFilesMessage(form.attachments);
  if (oversizedDeclared) {
    console.warn("[travel-submit] step=fileSizeCheck rejected (declared)");
    return NextResponse.json({ error: oversizedDeclared }, { status: 413 });
  }

  const declaredTotal = submissionTotalBytes(buffer.byteLength, form.attachments.map((f) => f.size));
  if (isOverSubmissionLimit(declaredTotal)) {
    console.warn(`[travel-submit] step=sizeCheck rejected declaredBytes=${declaredTotal}`);
    return NextResponse.json({ error: submissionTooLargeMessage(declaredTotal) }, { status: 413 });
  }

  const hrRecipient = process.env.HR_RECIPIENT;
  if (!hrRecipient) {
    console.error("[travel-submit] step=config error=missing HR_RECIPIENT");
    return NextResponse.json({ error: "Couldn't email HR — please try again" }, { status: 500 });
  }

  const label = buildSubmissionLabel(form.header.team, form.header.name, "TR", form.header.month, meta.number as number);
  const isUpdated = meta.type === "updated";
  const hasAir = hasAirTravel(form.trips);
  const subject = buildSubmissionEmailSubject(label, isUpdated, hasAir);
  const fileName = buildSubmissionFileName(label, isUpdated);

  // The traveller goes in To alongside HR -- both are primary recipients of the one email, not
  // CC/BCC (see Fix 4). A blank traveller email must never fail the whole submission; today
  // validateForm already requires header.email, so this branch is a defensive fallback only.
  const travellerEmail = form.header.email.trim();
  if (!travellerEmail) {
    console.error("[travel-submit] step=recipients warning=traveller email empty, sending to HR only");
  }
  const recipients = travellerEmail ? [hrRecipient, travellerEmail] : [hrRecipient];

  // The Excel and every Approval Attachment go to HR as real email attachments -- the 20 MB
  // check above guarantees they fit. Mirrors app/api/travel/claim/submit/route.ts.
  let attachments: GraphEmailAttachmentBuffer[];
  let fetchedFiles: GraphEmailAttachmentBuffer[];
  try {
    fetchedFiles = await Promise.all(
      form.attachments.map(async (file, i) => {
        // Blobs are private -- a plain fetch(url) isn't authenticated and would 403. get()
        // reads them server-side using BLOB_READ_WRITE_TOKEN instead.
        const result = await get(file.url, { access: "private" });
        if (!result || result.statusCode !== 200) {
          throw new Error(`Fetching file ${i + 1} from Blob failed (status ${result?.statusCode ?? "none"})`);
        }
        const arrayBuffer = await new Response(result.stream).arrayBuffer();
        return {
          name: file.name,
          contentType: file.contentType || "application/octet-stream",
          content: Buffer.from(arrayBuffer),
        };
      }),
    );
    const excelAttachment: GraphEmailAttachmentBuffer = { name: fileName, contentType: XLSX_CONTENT_TYPE, content: buffer };
    attachments = [excelAttachment, ...fetchedFiles];
    console.log(`[travel-submit] step=fetchBlobs ok count=${fetchedFiles.length}`);
  } catch (e) {
    console.error(`[travel-submit] step=fetchBlobs error ${errorSummary(e)}`);
    return NextResponse.json({ error: "Couldn't prepare the uploaded attachments — please try again" }, { status: 502 });
  }

  // Same 4 MB per-file and 20 MB total checks with the real bytes actually fetched (the declared
  // sizes come from the browser). Still before the send, so nothing is emailed and nothing is deleted.
  const oversizedReal = oversizedFilesMessage(fetchedFiles.map((f) => ({ name: f.name, size: f.content.byteLength })));
  if (oversizedReal) {
    console.warn("[travel-submit] step=fileSizeCheck rejected (real)");
    return NextResponse.json({ error: oversizedReal }, { status: 413 });
  }
  const realTotal = submissionTotalBytes(0, attachments.map((a) => a.content.byteLength));
  if (isOverSubmissionLimit(realTotal)) {
    console.warn(`[travel-submit] step=sizeCheck rejected realBytes=${realTotal}`);
    return NextResponse.json({ error: submissionTooLargeMessage(realTotal) }, { status: 413 });
  }

  try {
    // New: the normal email, as before. Updated: a reply to the earlier email of the same
    // submission when one is found, otherwise the normal [UPDATED] email (lib/email/submission-email.ts).
    const sent = await sendSubmissionEmail({
      label,
      isUpdated,
      subject,
      hasAir,
      bodyText: buildEmailBody(form, meta, grandTotal.totalAmountMmk, fileName),
      to: recipients,
      replyTo: form.header.email,
      hrRecipient,
      travellerEmail,
      attachments,
    });
    console.log(`[travel-submit] step=sendMail ok mode=${sent.mode}${sent.mode === "new" ? ` reason=${sent.reason}` : ""}`);
  } catch (e) {
    console.error(`[travel-submit] step=sendMail error ${errorSummary(e)}`);
    if (e instanceof ReplySendError && e.unclear) {
      // The reply may have gone out -- don't invite a blind retry that could email HR twice.
      return NextResponse.json({ error: UNCLEAR_SEND_MESSAGE }, { status: 502 });
    }
    // ORDERING: the email did not go out -- keep every attachment blob so the user can retry
    // without re-uploading. Cleanup below must only ever run after this point, never before it.
    return NextResponse.json({ error: "Couldn't email HR — please try again" }, { status: 502 });
  }

  // The email is already sent at this point -- nothing below may turn a successful send into
  // a reported failure. addSubmission logs a local record for the portal's own listing; on
  // Vercel its filesystem write can fail (read-only fs), and that must not mask the send.
  try {
    await addSubmission({
      id: `TRV-${Date.now().toString(36).toUpperCase()}`,
      createdAt: new Date().toISOString(),
      month: form.header.month,
      team: form.header.team,
      name: form.header.name,
      dutyStation: form.header.dutyStation,
      grandTotalPerDiemUsd: grandTotal.totalPerDiemUsd,
      grandTotalAmountMmk: grandTotal.totalAmountMmk,
    });
    console.log("[travel-submit] step=addSubmission ok");
  } catch (e) {
    console.error(`[travel-submit] step=addSubmission error (non-fatal, email already sent) ${errorSummary(e)}`);
  }

  // Blob is a STAGING area only, between upload and submission -- these are HR approval
  // attachments and shouldn't persist in storage once safely emailed. Delete exactly this
  // submission's own attachment URLs -- see deleteRequestUploadBlobs's own comment for why this
  // must never become a request-uploads/ prefix sweep (other travellers may be uploading
  // concurrently under that same prefix). A failed cleanup is never shown to the user -- the
  // submission already succeeded -- it's only logged server-side.
  try {
    const deleted = await deleteRequestUploadBlobs(form.attachments.map((f) => f.url));
    console.log(`[travel-submit] step=cleanupBlobs ok deleted=${deleted.length}/${form.attachments.length}`);
  } catch (e) {
    console.error(`[travel-submit] step=cleanupBlobs error (non-fatal, email already sent) ${errorSummary(e)}`);
  }

  // Same buffer that was just attached to the HR email -- returned here so the traveller's own
  // downloaded copy (auto-download + the success page's fallback button) is byte-identical to
  // what HR received, not a separately regenerated file. Mirrors the Travel Claim submit route.
  return NextResponse.json({
    ok: true,
    excelFileName: fileName,
    excelBase64: buffer.toString("base64"),
  });
}
