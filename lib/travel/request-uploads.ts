// Shared by the upload UI, form validation, and the submit route -- one source of truth for
// the size rules around Travel Request's Approval Attachments, mirroring the same-purpose
// constants in lib/travel/claim/documents.ts (kept as a separate module rather than imported --
// Travel Request must stay buildable/mergeable without the Travel Claim feature branch).

// The 4 MB per-file limit and the 20 MB total (Excel + all files) are shared with Travel Claim:
// see lib/travel/submission-size.ts.

/** Blob storage is a STAGING area only, between upload and submission -- never permanent storage
 * (see request-uploads-cleanup.ts). Shared by the upload route (where the prefix is set) and the
 * cleanup path (where it's validated) so the two can never drift apart. */
export const REQUEST_UPLOADS_PREFIX = "request-uploads/";

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}
