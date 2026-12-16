// Shared by the upload UI, form validation, and the submit route -- one source of truth for
// the per-file size/type rules in the Travel Claim spec, so the client-side reject message and
// the server never drift apart.

import type { ClaimDocuments } from "./types";

/**
 * Per-file cap: reject at selection, before the file ever reaches the upload route.
 * Uploads go browser -> our API route (multipart) -> Blob, so this must stay under Vercel's
 * ~4.5MB serverless request body limit, with headroom for multipart overhead.
 */
export const MAX_FILE_BYTES = 4 * 1024 * 1024; // 4 MB

// The 20 MB total (Excel + all files) is shared with Travel Request: see lib/travel/submission-size.ts.

/** Blob storage is a STAGING area only, between upload and submission -- never permanent storage
 * (see lib/travel/claim/blob-cleanup.ts). Shared by the upload route (where the prefix is set)
 * and the cleanup path (where it's validated) so the two can never drift apart. */
export const CLAIM_UPLOADS_PREFIX = "claim-uploads/";

export type SingleDocKey = "travelRequest" | "travelCover" | "travelReport";
export type OptionalDocKey = "justification" | "approvedEmail" | "airTicket" | "declaration" | "certificate";
export type DocKey = SingleDocKey | "voucher" | OptionalDocKey;

export const OPTIONAL_DOC_KEYS: OptionalDocKey[] = [
  "justification", "approvedEmail", "airTicket", "declaration", "certificate",
];

/** Stable checklist order -- drives both the email's attachment order and its document listing.
 * HR wants a predictable email order (Cover, [Excel], Request, Voucher(s), Report, then the
 * optional checkbox docs) -- see app/api/travel/claim/submit/route.ts for where the generated
 * Excel gets spliced in as "Travel Claim", between Travel Cover and Travel Request. */
export const ALL_DOC_KEYS: DocKey[] = ["travelCover", "travelRequest", "voucher", "travelReport", ...OPTIONAL_DOC_KEYS];

export const DOC_LABELS: Record<DocKey, string> = {
  travelRequest: "Travel Request",
  travelCover: "Travel Cover",
  travelReport: "Travel Report",
  voucher: "Voucher",
  justification: "Justification",
  approvedEmail: "Approved Email",
  airTicket: "Air Ticket",
  declaration: "Declaration",
  certificate: "Certificate",
};

export function isPdfFile(file: File): boolean {
  return file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}

export function totalDocumentBytes(documents: ClaimDocuments): number {
  return (Object.keys(documents) as DocKey[]).reduce(
    (sum, key) => sum + documents[key].reduce((s, f) => s + f.size, 0),
    0,
  );
}
