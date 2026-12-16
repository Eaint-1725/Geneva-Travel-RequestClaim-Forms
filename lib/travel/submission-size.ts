// One total-size rule for BOTH Travel Request and Travel Claim: the generated Excel plus every
// uploaded file must be 20 MB or less, because everything goes to HR as a real email attachment.
// There is no "send the rest as links" fallback -- uploads are private, staging-only blobs that
// are deleted right after the email is sent, so a link could never be opened by HR.
//
// Shared by both forms (to disable Submit and show the message) and both submit routes (to refuse
// an over-limit submission before anything is sent or deleted), so the two can never disagree.

const BYTES_PER_MB = 1024 * 1024;

/** Excel + all uploaded files, per submission. */
export const MAX_SUBMISSION_BYTES = 20 * BYTES_PER_MB;

/**
 * The browser can't know the Excel's exact size before the server builds it, so the form adds
 * this allowance for it. A generated workbook without a signature image measured 11-15 KB
 * (1 to 30 rows), and the embedded __data sheet's own size cap stops it from growing much
 * further, so 100 KB is ample headroom. The signature image is embedded in the
 * Excel too, so its own size is added on top (see estimateExcelBytes). The server always
 * re-checks with the real Excel size.
 */
export const EXCEL_ALLOWANCE_BYTES = 100 * 1024;

/** Decoded size of a base64 data URL (the signature image embedded in the Excel); 0 if absent. */
function dataUrlBytes(dataUrl: string | null | undefined): number {
  if (!dataUrl) return 0;
  const comma = dataUrl.indexOf(",");
  const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

/** Browser-side estimate of the Excel's size: the fixed allowance plus the embedded signature. */
export function estimateExcelBytes(signatureDataUrl: string | null | undefined): number {
  return EXCEL_ALLOWANCE_BYTES + dataUrlBytes(signatureDataUrl);
}

export function submissionTotalBytes(excelBytes: number, fileSizes: number[]): number {
  return fileSizes.reduce((sum, size) => sum + size, excelBytes);
}

export function isOverSubmissionLimit(totalBytes: number): boolean {
  return totalBytes > MAX_SUBMISSION_BYTES;
}

/** MB with one decimal, rounded UP, so a total that is even 1 byte over 20 MB never displays
 * as "20.0 MB" next to a message saying it's over the limit. */
export function formatSubmissionMb(bytes: number): string {
  return `${(Math.ceil((bytes / BYTES_PER_MB) * 10) / 10).toFixed(1)} MB`;
}

export const MAX_SUBMISSION_LABEL = "20 MB";

/** The one over-limit message: shown next to Submit, in the documents section, and returned by
 * both submit routes. */
export function submissionTooLargeMessage(totalBytes: number): string {
  return `Your files total ${formatSubmissionMb(totalBytes)}. The limit is ${MAX_SUBMISSION_LABEL}. Please remove, compress or combine some files.`;
}
