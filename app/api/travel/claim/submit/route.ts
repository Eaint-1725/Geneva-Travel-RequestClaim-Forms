import { NextRequest, NextResponse } from "next/server";
import { get } from "@vercel/blob";
import { buildTravelClaimWorkbook } from "@/lib/travel/claim/export-workbook";
import { validateClaimForm } from "@/lib/travel/claim/validation";
import { rowFieldKey } from "@/lib/travel/validation";
import { getUnRates } from "@/lib/travel/un-rates-cache";
import { type GraphEmailAttachmentBuffer } from "@/lib/email/graph";
import { ReplySendError, sendSubmissionEmail } from "@/lib/email/submission-email";
import { formatMmk, ordinal, todayIso } from "@/lib/travel/format";
import { buildSubmissionEmailSubject, buildSubmissionFileName, buildSubmissionLabel, hasAirTravel } from "@/lib/travel/submission-naming";
import { ALL_DOC_KEYS, DOC_LABELS, type DocKey } from "@/lib/travel/claim/documents";
import { isOverSubmissionLimit, oversizedFilesMessage, submissionTooLargeMessage, submissionTotalBytes } from "@/lib/travel/submission-size";
import { deleteClaimUploadBlobs } from "@/lib/travel/claim/blob-cleanup";
import { errorSummary } from "@/lib/safe-log";
import type { DocScanStatus, TravelClaimForm, UploadedFile } from "@/lib/travel/claim/types";
import {
  SUBMISSION_NOTE_MAX_LENGTH,
  SUBMISSION_NUMBER_MAX,
  SUBMISSION_NUMBER_MIN,
  type SubmissionMeta,
} from "@/lib/travel/types";

export const runtime = "nodejs";
// Excel build + several Blob fetches + Graph draft/attach(es)/send can run well past Vercel's
// default 10s limit, especially with multiple large documents -- raise the budget accordingly.
export const maxDuration = 60;

// Shown when an Updated reply's send outcome is unclear (see lib/email/submission-email.ts).
const UNCLEAR_SEND_MESSAGE =
  "We couldn't confirm that your update reached HR. Please check your inbox for the email before submitting again.";

const XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

interface DocToSend {
  key: DocKey;
  label: string;
  file: UploadedFile;
}

interface SubmitClaimRequestBody {
  form: TravelClaimForm;
  meta: SubmissionMeta;
}

// Duplicated rather than imported from app/api/travel/submit/route.ts -- same reasoning as the
// EMAIL_RE duplication in lib/travel/claim/validation.ts: exporting this purely to share it isn't
// worth touching the Travel Request route (see the claim's conflict-avoidance rules).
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

/** Where "Travel Claim" (the generated Excel, not a DocKey -- it's never uploaded) belongs among
 * `attached`'s already-ordered entries: right after any Travel Cover entry, right before Travel
 * Request. Falls back to the front when there's no Travel Cover among the attached docs, so the
 * position is always defined. Shared by the body listing and the real Graph attachment order so
 * they can never drift. */
function excelInsertIndex(attached: DocToSend[]): number {
  const idx = attached.findIndex((d) => d.key !== "travelCover");
  return idx === -1 ? attached.length : idx;
}

/** Lines for the block shown above the traveller/summary details -- empty when a new claim has
 * no note, so the body is byte-for-byte identical to today's when there's nothing to add. */
function buildNoteBlockLines(meta: SubmissionMeta): string[] {
  const note = meta.note.trim();
  if (meta.type === "updated") {
    return ["*** UPDATED CLAIM — this replaces a previous submission ***", `What changed: ${note}`, ""];
  }
  if (note) {
    return [`Note from traveller: ${note}`, ""];
  }
  return [];
}

/** Trailing block flagging any pre-submit scan check the traveller overrode (or a document whose
 * scan was unavailable and was manually self-confirmed instead) -- HR visibility only, see
 * DocScanStatus. Empty when nothing was overridden, so most emails carry no trace of this at all. */
function buildScanOverrideLines(coverScanStatus?: DocScanStatus, reportScanStatus?: DocScanStatus): string[] {
  const lines: string[] = [];
  const addDoc = (label: string, status?: DocScanStatus) => {
    if (!status) return;
    if (!status.scanAvailable) lines.push(`- ${label}: automated scan unavailable — traveller manually confirmed it's complete`);
    for (const c of status.overriddenChecks) lines.push(`- ${label}: ${c} (overridden by traveller)`);
  };
  addDoc("Travel Cover", coverScanStatus);
  addDoc("Travel Report", reportScanStatus);
  return lines.length > 0 ? ["", "⚠ Scan overrides:", ...lines] : [];
}

/** Trailing block listing every row whose exchange rate may be outdated (UN rate service down --
 * see validateClaimForm's warnings). Empty when there are none, so normal emails are unchanged. */
function buildRateWarningLines(form: TravelClaimForm, warnings: Record<string, string>): string[] {
  const lines: string[] = [];
  form.trips.forEach((trip, t) => {
    trip.rows.forEach((row, r) => {
      const warning = warnings[rowFieldKey(trip.id, row.id, "exchangeRate")];
      if (warning) lines.push(`- Trip ${t + 1}, Row ${r + 1} (${row.date}): ${warning}`);
    });
  });
  return lines.length > 0 ? ["", "⚠ Exchange-rate warnings (please verify before approving):", ...lines] : [];
}

function buildEmailBody(
  form: TravelClaimForm,
  meta: SubmissionMeta,
  grandTotalMmk: number,
  excelFileName: string,
  attached: DocToSend[],
  rateWarningLines: string[],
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
    `The completed travel claim Excel is attached. Replies to this email go directly to the traveller (${form.header.email}).`,
  ];

  // Excel isn't a DocKey (never uploaded) -- spliced into the same position it gets spliced
  // into the real attachment array below, so the labelled order here always matches what's
  // actually attached to the email.
  lines.push("", "Attached documents (in order):");
  const insertAt = excelInsertIndex(attached);
  attached.slice(0, insertAt).forEach((d) => lines.push(`- ${d.label}: ${d.file.name}`));
  lines.push(`- Travel Claim: ${excelFileName}`);
  attached.slice(insertAt).forEach((d) => lines.push(`- ${d.label}: ${d.file.name}`));

  lines.push(...buildScanOverrideLines(form.coverScanStatus, form.reportScanStatus));
  lines.push(...rateWarningLines);
  return lines.join("\n");
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  let form: TravelClaimForm;
  let meta: SubmissionMeta;
  try {
    const body = (await req.json()) as Partial<SubmitClaimRequestBody>;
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

  // Re-derive the UN rate history server-side (never trust a client-supplied rate) -- the
  // same source used to render the rows and to validate them.
  const { rates: unRates, stale: ratesStale } = await getUnRates();

  const { isValid, errors, warnings } = validateClaimForm(form, unRates, ratesStale);
  if (!isValid) {
    return NextResponse.json({ error: "The claim is missing required fields", errors }, { status: 400 });
  }
  const rateWarningLines = buildRateWarningLines(form, warnings);
  if (rateWarningLines.length > 0) console.warn(`[claim-submit] step=validate rateWarnings=${Object.keys(warnings).length}`);

  // Built before the send so the slow-ish step (workbook generation) never lands after the
  // email is already on its way -- the send is the point past which a failure must not read
  // as "email failed" to the client.
  const { buffer: excelBuffer, grandTotal } = await buildTravelClaimWorkbook(form, unRates);
  console.log("[claim-submit] step=excel ok");

  // Flatten every uploaded document in a stable, checklist order -- the same list drives the size
  // check, the attachments and the email body's document listing.
  const allDocs: DocToSend[] = ALL_DOC_KEYS.flatMap((key) =>
    form.documents[key].map((file) => ({ key, label: DOC_LABELS[key], file })),
  );

  // 20 MB cap on Excel + every document (see lib/travel/submission-size.ts). First check with the
  // declared file sizes, before fetching anything; the real fetched bytes are checked again below.
  // Either way, an over-limit claim returns here: no email is sent and no blob is deleted, so the
  // traveller can remove/compress files and submit again. Mirrors app/api/travel/submit/route.ts.
  // The 4 MB per-file limit is enforced at selection and by the upload route; checked again here
  // (declared sizes now, real bytes after fetching) so an oversized file can never be emailed.
  const oversizedDeclared = oversizedFilesMessage(allDocs.map((d) => d.file));
  if (oversizedDeclared) {
    console.warn("[claim-submit] step=fileSizeCheck rejected (declared)");
    return NextResponse.json({ error: oversizedDeclared }, { status: 413 });
  }

  const declaredTotal = submissionTotalBytes(excelBuffer.byteLength, allDocs.map((d) => d.file.size));
  if (isOverSubmissionLimit(declaredTotal)) {
    console.warn(`[claim-submit] step=sizeCheck rejected declaredBytes=${declaredTotal}`);
    return NextResponse.json({ error: submissionTooLargeMessage(declaredTotal) }, { status: 413 });
  }

  const hrRecipient = process.env.HR_RECIPIENT;
  if (!hrRecipient) {
    console.error("[claim-submit] step=config error=missing HR_RECIPIENT");
    return NextResponse.json({ error: "Couldn't email HR — please try again" }, { status: 500 });
  }

  const label = buildSubmissionLabel(form.header.team, form.header.name, "TC", form.header.month, meta.number as number);
  const isUpdated = meta.type === "updated";
  const hasAir = hasAirTravel(form.trips);
  const subject = buildSubmissionEmailSubject(label, isUpdated, hasAir);
  const excelFileName = buildSubmissionFileName(label, isUpdated);

  // The traveller goes in To alongside HR -- both are primary recipients of the one email, not
  // CC/BCC (see Fix 4). A blank traveller email must never fail the whole submission; today
  // validateClaimForm already requires header.email, so this branch is a defensive fallback only.
  const travellerEmail = form.header.email.trim();
  if (!travellerEmail) {
    console.error("[claim-submit] step=recipients warning=traveller email empty, sending to HR only");
  }
  const recipients = travellerEmail ? [hrRecipient, travellerEmail] : [hrRecipient];

  // The Excel and every document go to HR as real email attachments -- the 20 MB check above
  // guarantees they fit.
  let attachments: GraphEmailAttachmentBuffer[];
  let fetchedDocs: GraphEmailAttachmentBuffer[];
  try {
    fetchedDocs = await Promise.all(
      allDocs.map(async (doc, i) => {
        // Blobs are private -- a plain fetch(url) isn't authenticated and would 403. get()
        // reads them server-side using BLOB_READ_WRITE_TOKEN instead.
        const result = await get(doc.file.url, { access: "private" });
        if (!result || result.statusCode !== 200) {
          throw new Error(`Fetching file ${i + 1} from Blob failed (status ${result?.statusCode ?? "none"})`);
        }
        const arrayBuffer = await new Response(result.stream).arrayBuffer();
        return {
          name: doc.file.name,
          contentType: doc.file.contentType || "application/octet-stream",
          content: Buffer.from(arrayBuffer),
        };
      }),
    );
    // Same position as the body's "Attached documents" listing -- right after Travel Cover,
    // right before Travel Request -- so the two never drift apart.
    const excelAttachment: GraphEmailAttachmentBuffer = { name: excelFileName, contentType: XLSX_CONTENT_TYPE, content: excelBuffer };
    const insertAt = excelInsertIndex(allDocs);
    attachments = [...fetchedDocs.slice(0, insertAt), excelAttachment, ...fetchedDocs.slice(insertAt)];
    console.log(`[claim-submit] step=fetchBlobs ok count=${fetchedDocs.length}`);
  } catch (e) {
    console.error(`[claim-submit] step=fetchBlobs error ${errorSummary(e)}`);
    return NextResponse.json({ error: "Couldn't prepare the uploaded documents — please try again" }, { status: 502 });
  }

  // Same 4 MB per-file and 20 MB total checks with the real bytes actually fetched (the declared
  // sizes come from the browser). Still before the send, so nothing is emailed and nothing is deleted.
  const oversizedReal = oversizedFilesMessage(fetchedDocs.map((f) => ({ name: f.name, size: f.content.byteLength })));
  if (oversizedReal) {
    console.warn("[claim-submit] step=fileSizeCheck rejected (real)");
    return NextResponse.json({ error: oversizedReal }, { status: 413 });
  }
  const realTotal = submissionTotalBytes(0, attachments.map((a) => a.content.byteLength));
  if (isOverSubmissionLimit(realTotal)) {
    console.warn(`[claim-submit] step=sizeCheck rejected realBytes=${realTotal}`);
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
      bodyText: buildEmailBody(form, meta, grandTotal.totalAmountMmk, excelFileName, allDocs, rateWarningLines),
      to: recipients,
      replyTo: form.header.email,
      hrRecipient,
      travellerEmail,
      attachments,
    });
    console.log(`[claim-submit] step=sendMail ok mode=${sent.mode}${sent.mode === "new" ? ` reason=${sent.reason}` : ""}`);
  } catch (e) {
    console.error(`[claim-submit] step=sendMail error ${errorSummary(e)}`);
    if (e instanceof ReplySendError && e.unclear) {
      // The reply may have gone out -- don't invite a blind retry that could email HR twice.
      return NextResponse.json({ error: UNCLEAR_SEND_MESSAGE }, { status: 502 });
    }
    // ORDERING: the email did not go out -- keep every blob so the user can retry without
    // re-uploading. Cleanup below must only ever run after this point, never before it.
    return NextResponse.json({ error: "Couldn't email HR — please try again" }, { status: 502 });
  }

  // Blob is a STAGING area only, between upload and submission -- these are HR claim documents
  // (names, positions, totals, signatures) and shouldn't persist in storage once safely emailed.
  // Delete exactly this submission's own document URLs -- see deleteClaimUploadBlobs's own
  // comment for why this must never become a claim-uploads/ prefix sweep (other travellers may be
  // uploading concurrently under that same prefix). A failed cleanup is never shown to the user --
  // the submission already succeeded -- it's only logged server-side.
  try {
    const deleted = await deleteClaimUploadBlobs(allDocs.map((d) => d.file.url));
    console.log(`[claim-submit] step=cleanupBlobs ok deleted=${deleted.length}/${allDocs.length}`);
  } catch (e) {
    console.error(`[claim-submit] step=cleanupBlobs error (non-fatal, email already sent) ${errorSummary(e)}`);
  }

  // Same buffer that was just attached to the HR email -- returned here so the traveller's own
  // downloaded copy is byte-identical to what HR received, not a separately regenerated file.
  return NextResponse.json({
    ok: true,
    attachedCount: allDocs.length,
    excelFileName,
    excelBase64: excelBuffer.toString("base64"),
  });
}
