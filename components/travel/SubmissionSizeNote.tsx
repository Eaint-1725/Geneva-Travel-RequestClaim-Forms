import {
  MAX_SUBMISSION_LABEL,
  formatSubmissionMb,
  isOverSubmissionLimit,
  submissionTooLargeMessage,
} from "@/lib/travel/submission-size";

/**
 * The 20 MB total (Excel + all files) shown in both forms -- see lib/travel/submission-size.ts.
 * `totalBytes` must already include the Excel allowance (estimateExcelBytes). `variant="summary"`
 * is the line in the documents section (limit + running total, plus the message when over);
 * `variant="message"` is only the over-limit message, for next to the Submit button.
 */
export default function SubmissionSizeNote({
  totalBytes,
  variant,
  testid,
}: {
  totalBytes: number;
  variant: "summary" | "message";
  testid: string;
}) {
  const over = isOverSubmissionLimit(totalBytes);
  const message = over ? (
    <p className="mt-1 text-xs text-red-600" role="alert" data-testid={`${testid}-over-limit`}>
      {submissionTooLargeMessage(totalBytes)}
    </p>
  ) : null;

  if (variant === "message") return message;

  return (
    <div data-testid={testid}>
      <p className="text-[11px] text-gray-500">
        Maximum total: {MAX_SUBMISSION_LABEL} (all files plus the generated Excel). Total so far:{" "}
        <strong className={over ? "text-red-600" : undefined} data-testid={`${testid}-total`}>
          {formatSubmissionMb(totalBytes)}
        </strong>
      </p>
      {message}
    </div>
  );
}
