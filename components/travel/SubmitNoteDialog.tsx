"use client";

import { ordinal } from "@/lib/travel/format";
import {
  SUBMISSION_NOTE_MAX_LENGTH,
  SUBMISSION_NUMBER_MAX,
  SUBMISSION_NUMBER_MIN,
  type SubmissionMeta,
  type SubmissionType,
} from "@/lib/travel/types";
import Button from "@/components/Button";

const inputCls = "w-full rounded border border-gray-300 px-2 py-2.5 text-base lg:py-1.5 lg:text-sm";

function optionsFor(kind: "request" | "claim"): { value: SubmissionType; label: string; hint?: string }[] {
  return [
    { value: "new", label: `New ${kind}` },
    { value: "updated", label: `Updated ${kind}`, hint: "I've already submitted this and need to change something" },
  ];
}

const SUBMISSION_NUMBERS = Array.from(
  { length: SUBMISSION_NUMBER_MAX - SUBMISSION_NUMBER_MIN + 1 },
  (_, i) => SUBMISSION_NUMBER_MIN + i,
);

export function isSubmitNoteValid(meta: SubmissionMeta): boolean {
  if (meta.number === null || meta.number < SUBMISSION_NUMBER_MIN || meta.number > SUBMISSION_NUMBER_MAX) return false;
  return meta.type === "updated" ? meta.note.trim().length > 0 : true;
}

// Shared by Travel Request and Travel Claim -- the dialog copy, gating, and testids are
// identical between the two, only the "request"/"claim" noun differs (see `kind`). Defaults to
// "request" so Travel Request's call site doesn't need to change at all.
export default function SubmitNoteDialog({
  open,
  meta,
  onChange,
  onCancel,
  onConfirm,
  busy,
  kind = "request",
  lockedTo,
  lockedReason,
  numberLocked = false,
}: {
  open: boolean;
  meta: SubmissionMeta;
  onChange: (next: SubmissionMeta) => void;
  onCancel: () => void;
  onConfirm: () => void;
  busy: boolean;
  kind?: "request" | "claim";
  /** Set when the form was populated via Import Excel -- the submission type must match what the
   * imported file actually was, so the OTHER option is disabled rather than just defaulted. Travel
   * Request's import is always a re-submission of itself (locks to "updated"); Travel Claim's
   * import also accepts a Travel Request source, which is a first-time claim (locks to "new") --
   * see the claim page's handleImported for how sourceDocType decides this. */
  lockedTo?: SubmissionType;
  /** Reason line shown under the locked options; falls back to a generic "must be sent as an
   * update" message (matching lockedTo="updated") when omitted. */
  lockedReason?: string;
  /** Set when the form was populated via Import Excel -- the submission number comes from the
   * imported file name and is shown but can't be changed (all three import cases). */
  numberLocked?: boolean;
}) {
  if (!open) return null;

  const noteRequired = meta.type === "updated";
  const canSend = isSubmitNoteValid(meta) && !busy;
  const options = optionsFor(kind);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      data-testid="travel-submit-dialog"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div className="max-h-[90vh] w-full max-w-md overflow-y-auto rounded-lg border border-gray-200 bg-white p-5 shadow-lg">
        <h2 className="mb-1 text-base font-semibold text-navy-900">Before we send this to HR</h2>
        <p className="mb-3 text-sm text-gray-500">Let HR know whether this is a new {kind} or a change to one already sent.</p>

        <fieldset className="mb-3 flex flex-col gap-2">
          <legend className="mb-0.5 block text-[11px] text-gray-500">Submission type</legend>
          {options.map((opt) => {
            const disabled = lockedTo !== undefined && opt.value !== lockedTo;
            return (
              <label
                key={opt.value}
                className={`flex items-start gap-2 rounded border px-3 py-2 text-sm ${
                  disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer"
                } ${meta.type === opt.value ? "border-primary bg-primary-light/30" : "border-gray-300"}`}
              >
                <input
                  type="radio"
                  name="submission-type"
                  className="mt-0.5"
                  checked={meta.type === opt.value}
                  disabled={disabled}
                  onChange={() => onChange({ ...meta, type: opt.value })}
                  data-testid={`travel-submit-dialog-type-${opt.value}`}
                />
                <span>
                  <span className="block font-medium text-navy-900">{opt.label}</span>
                  {opt.hint && <span className="block text-[11px] text-gray-500">{opt.hint}</span>}
                </span>
              </label>
            );
          })}
          {lockedTo && (
            <p className="text-[11px] text-gray-500" data-testid="travel-submit-dialog-locked-note">
              {lockedReason ?? "Imported from an existing submission — this must be sent as an update."}
            </p>
          )}
        </fieldset>

        <label className="mb-3 block text-sm">
          <span className="mb-0.5 block text-[11px] text-gray-500">Submission number</span>
          <select
            className={`${inputCls} ${numberLocked ? "cursor-not-allowed bg-gray-100 font-medium text-navy-900" : ""}`}
            value={meta.number ?? ""}
            disabled={numberLocked}
            onChange={(e) => {
              if (numberLocked) return;
              onChange({ ...meta, number: e.target.value ? Number(e.target.value) : null });
            }}
            data-testid="travel-submit-dialog-number"
          >
            <option value="">— select —</option>
            {SUBMISSION_NUMBERS.map((n) => (
              <option key={n} value={n}>{ordinal(n)} time</option>
            ))}
          </select>
          {numberLocked && (
            <span className="mt-0.5 block text-[11px] text-gray-500" data-testid="travel-submit-dialog-number-locked-note">
              Set from the imported file.
            </span>
          )}
        </label>

        <label className="mb-1 block text-sm">
          <span className="mb-0.5 block text-[11px] text-gray-500">
            {noteRequired ? "What changed?" : "Anything HR should know? (optional)"}
          </span>
          <textarea
            className={`${inputCls}`}
            rows={3}
            maxLength={SUBMISSION_NOTE_MAX_LENGTH}
            value={meta.note}
            placeholder={noteRequired ? "e.g. Changed travel dates for Trip 1 from 30 Jul to 2 Aug." : ""}
            onChange={(e) => onChange({ ...meta, note: e.target.value })}
            data-testid="travel-submit-dialog-note"
          />
        </label>
        <p className="mb-3 text-right text-[11px] text-gray-400" data-testid="travel-submit-dialog-note-counter">
          {meta.note.length}/{SUBMISSION_NOTE_MAX_LENGTH}
        </p>

        <div className="flex flex-col gap-2 lg:flex-row lg:items-center">
          <Button
            type="button"
            variant="primary"
            onClick={onConfirm}
            disabled={!canSend}
            className="max-lg:min-h-[44px] max-lg:w-full"
            data-testid="travel-submit-dialog-send"
          >
            {busy ? "Sending…" : "Send to HR"}
          </Button>
          <Button type="button" variant="secondary" onClick={onCancel} disabled={busy} className="max-lg:min-h-[44px] max-lg:w-full" data-testid="travel-submit-dialog-cancel">
            Cancel / Back to form
          </Button>
        </div>
      </div>
    </div>
  );
}
