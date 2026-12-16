import { checkRowDaySpanBoundary, rowFieldKey, validateRow } from "../validation";
import { isRateOutdatedForDate, latestRate, type UnRate } from "../un-rates";
import { formatDateLong } from "../format";
import { resolveRowRate } from "./rate";
import { teamUsesNotes } from "../team-rules";
import type { TravelClaimForm } from "./types";

export interface ValidationResult {
  errors: Record<string, string>;
  isValid: boolean;
  /**
   * Same keys as `errors` (e.g. rowFieldKey(trip, row, "exchangeRate")), but never blocks
   * submit/export and never affects isValid -- shown to the traveller and listed in the HR email.
   */
  warnings: Record<string, string>;
}

// Duplicated rather than imported from ../validation -- that file doesn't export its EMAIL_RE,
// and exporting a private const purely to reuse a two-line regex isn't worth the shared-file
// touch (see the claim's conflict-avoidance rules).
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Same shape as validateForm (lib/travel/validation.ts), minus the header-level exchange rate
 * check -- Travel Claim has no such field -- plus a per-row check that a rate could actually
 * be resolved for that row's Date. `unRates` must be the same UN rate history used to render
 * the rows (see resolveRowRate), so this agrees with what the user sees on screen.
 * `ratesStale` is UnRatesPayload.stale from the same fetch: when true, a row dated after the
 * newest rate on file gets a warning (not an error) -- see isRateOutdatedForDate.
 */
export function validateClaimForm(form: TravelClaimForm, unRates: UnRate[], ratesStale = false): ValidationResult {
  const errors: Record<string, string> = {};
  const warnings: Record<string, string> = {};
  const newestRate = latestRate(unRates);
  const { header, trips, signature, documents } = form;

  if (!header.month) errors["header.month"] = "Month is required";

  if (!header.team) errors["header.team"] = "Team is required";
  if (!header.name.trim()) errors["header.name"] = "Name of traveller is required";
  if (!header.position.trim()) errors["header.position"] = "Position is required";
  if (!header.dutyStation.trim()) errors["header.dutyStation"] = "Duty Station is required";

  if (!header.email.trim()) errors["header.email"] = "Email is required";
  else if (!EMAIL_RE.test(header.email.trim())) errors["header.email"] = "Enter a valid email address";

  if (teamUsesNotes(header.team) && !(header.notes ?? "").trim()) errors["header.notes"] = "Notes is required";

  if (documents.travelRequest.length > 1) errors["documents.travelRequest"] = "Only one Travel Request file is allowed";
  else if (documents.travelRequest.length === 0) errors["documents.travelRequest"] = "Attach the Travel Request PDF";

  if (documents.travelCover.length > 1) errors["documents.travelCover"] = "Only one Travel Cover file is allowed";
  else if (documents.travelCover.length === 0) errors["documents.travelCover"] = "Attach the Travel Cover PDF";
  if (documents.travelReport.length > 1) errors["documents.travelReport"] = "Only one Travel Report file is allowed";
  else if (documents.travelReport.length === 0) errors["documents.travelReport"] = "Attach the Travel Report PDF";

  if (documents.voucher.length === 0) errors["documents.voucher"] = "Attach at least one Voucher file";

  if (trips.length === 0) {
    errors["trips"] = "Add at least one trip";
  } else {
    for (const trip of trips) {
      for (const row of trip.rows) {
        // "ceiling" against the claim's own Submission Date, NOT the Month (Month is just a
        // period label for Claim -- see validateRow's own comment). `header.month` is still
        // passed positionally but is ignored in "ceiling" mode.
        validateRow(row, trip.id, header.month, errors, "ceiling", header.submissionDate, true);
        if (row.date && !resolveRowRate(row.date, unRates)) {
          errors[rowFieldKey(trip.id, row.id, "exchangeRate")] = "No UN rate on file for this date";
        } else if (newestRate && isRateOutdatedForDate(row.date, unRates, ratesStale)) {
          warnings[rowFieldKey(trip.id, row.id, "exchangeRate")] =
            `Rate may be outdated — newest rate on file is from ${formatDateLong(newestRate.effectiveDate)} and the live UN rate service is unavailable.`;
        }
        checkRowDaySpanBoundary(row, trip.id, errors, unRates);
      }
    }
  }

  if (!signature) errors["signature"] = "Employee signature is required — draw or upload one";

  return { errors, isValid: Object.keys(errors).length === 0, warnings };
}
