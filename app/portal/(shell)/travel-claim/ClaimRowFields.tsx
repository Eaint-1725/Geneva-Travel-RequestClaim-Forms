"use client";

import Field from "@/components/travel/Field";
import { AREAS, DEDUCTIONS, MODES_OF_TRAVEL, TOWNSHIPS, calcTerminalAllowanceUsd } from "@/lib/travel/rates";
import { formatMmk, formatUsd } from "@/lib/travel/format";
import type { Row } from "@/lib/travel/types";
import { formatAutoRateCaption, type UnRate } from "@/lib/travel/un-rates";

const inputCls = "rounded border border-gray-300 px-2 py-2.5 text-base lg:py-1.5 lg:text-sm";

function numOrNull(v: string): number | null {
  if (v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export default function ClaimRowFields({
  row,
  rowIndex,
  rowLabel,
  onChange,
  errors,
  warnings,
  resolvedRate,
  perDiemUsd,
  amountMmk,
  submissionDate,
}: {
  row: Row;
  rowIndex: number;
  rowLabel: string;
  onChange: (row: Row) => void;
  errors: Record<string, string>;
  /** Non-blocking warnings for this row, keyed like `errors` (e.g. exchangeRate). */
  warnings: Record<string, string>;
  /** The UN rate resolved for this row's Date (§4), or null if no Date yet / none on file. */
  resolvedRate: UnRate | null;
  perDiemUsd: number;
  amountMmk: number;
  /** Header's Submission Date -- the row Date's ceiling (see validateRow). Empty until chosen. */
  submissionDate: string;
}) {
  const set = <K extends keyof Row>(field: K, value: Row[K]) => onChange({ ...row, [field]: value });
  const tid = (suffix: string) => `travel-claim-row-${rowIndex}-${suffix}`;

  const setMode = (mode: string) => {
    if (mode === "Air") {
      onChange({ ...row, mode, terminalAllowanceUsd: calcTerminalAllowanceUsd(row.fromArea, row.toArea) });
    } else {
      onChange({ ...row, mode, airTicketMmk: null, terminalAllowanceUsd: null });
    }
  };

  const setFromArea = (fromArea: string) => {
    if (row.mode === "Air") {
      onChange({ ...row, fromArea, terminalAllowanceUsd: calcTerminalAllowanceUsd(fromArea, row.toArea) });
    } else {
      onChange({ ...row, fromArea });
    }
  };

  const setToArea = (toArea: string) => {
    if (row.mode === "Air") {
      onChange({ ...row, toArea, terminalAllowanceUsd: calcTerminalAllowanceUsd(row.fromArea, toArea) });
    } else {
      onChange({ ...row, toArea });
    }
  };

  const rateCaption = !row.date
    ? "Set a date to derive the rate"
    : resolvedRate
      ? formatAutoRateCaption(resolvedRate)
      : "No UN rate on file for this date";

  // Gentle nudge instead of a confusing validation error while there's nothing to check the row
  // Date against yet (see validateRow) -- suppressed once an error already shows on this field,
  // so the two never stack.
  const dateHint = !submissionDate && !errors.date ? "Select the submission date first" : undefined;

  return (
    <div className="mb-2" data-testid={`travel-claim-row-${rowIndex}`}>
      <p className="mb-1 text-[11px] uppercase tracking-wide text-gray-500">{rowLabel}</p>
      <div className="flex flex-col gap-3 md:grid md:grid-cols-2 md:gap-x-3 md:gap-y-3 lg:flex lg:flex-row lg:flex-wrap lg:gap-2">
        <Field label="Date" error={errors.date} hint={dateHint} hintTestId={tid("date-hint")} width="w-full lg:w-36">
          <input type="date" className={`${inputCls} w-full`} value={row.date} onChange={(e) => set("date", e.target.value)} data-testid={tid("date")} />
        </Field>
        <Field label="From (Area)" error={errors.fromArea} width="w-full lg:w-40">
          <select className={`${inputCls} w-full`} value={row.fromArea} onChange={(e) => setFromArea(e.target.value)} data-testid={tid("from-area")}>
            <option value="">— select —</option>
            {AREAS.map((a) => <option key={a.name} value={a.name}>{a.name}</option>)}
          </select>
        </Field>
        <Field label={`From Township${row.fromArea === "Elsewhere" ? "" : " (optional)"}`} error={errors.fromTownship} width="w-full lg:w-40">
          <select className={`${inputCls} w-full`} value={row.fromTownship} onChange={(e) => set("fromTownship", e.target.value)} data-testid={tid("from-township")}>
            <option value="">—</option>
            {TOWNSHIPS.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </Field>
        <Field label="To (Area)" error={errors.toArea} width="w-full lg:w-40">
          <select className={`${inputCls} w-full`} value={row.toArea} onChange={(e) => setToArea(e.target.value)} data-testid={tid("to-area")}>
            <option value="">— select —</option>
            {AREAS.map((a) => <option key={a.name} value={a.name}>{a.name}</option>)}
          </select>
        </Field>
        <Field label={`To Township${row.toArea === "Elsewhere" ? "" : " (optional)"}`} error={errors.toTownship} width="w-full lg:w-40">
          <select className={`${inputCls} w-full`} value={row.toTownship} onChange={(e) => set("toTownship", e.target.value)} data-testid={tid("to-township")}>
            <option value="">—</option>
            {TOWNSHIPS.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </Field>
        <Field label="Mode of Travel" error={errors.mode} width="w-full lg:w-36">
          <select className={`${inputCls} w-full`} value={row.mode} onChange={(e) => setMode(e.target.value)} data-testid={tid("mode")}>
            <option value="">— select —</option>
            {MODES_OF_TRAVEL.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        </Field>
        <Field label="No of days" error={errors.noOfDays} width="w-full lg:w-20">
          <input type="number" min="0" step="1" className={`${inputCls} w-full`} value={row.noOfDays ?? ""} onChange={(e) => set("noOfDays", numOrNull(e.target.value))} data-testid={tid("days")} />
        </Field>
        <Field label="Deductions" error={errors.deduction} width="w-full lg:w-56">
          <select className={`${inputCls} w-full`} value={row.deduction} onChange={(e) => set("deduction", e.target.value)} data-testid={tid("deduction")}>
            <option value="">— select —</option>
            {DEDUCTIONS.map((d) => <option key={d.label} value={d.label}>{d.label}</option>)}
          </select>
        </Field>
        <Field label="Travel cost + Hotel Bill (MMK)" error={errors.travelHotelMmk} width="w-full lg:w-44">
          <input type="number" min="0" className={`${inputCls} w-full`} value={row.travelHotelMmk ?? ""} onChange={(e) => set("travelHotelMmk", numOrNull(e.target.value))} data-testid={tid("travel-hotel")} />
        </Field>
        {row.mode === "Air" && (
          <>
            <Field label="Air Ticket Cost (MMK, required)" error={errors.airTicketMmk} width="w-full lg:w-40">
              <input type="number" min="0" className={`${inputCls} w-full`} value={row.airTicketMmk ?? ""} onChange={(e) => set("airTicketMmk", numOrNull(e.target.value))} data-testid={tid("air-ticket")} />
            </Field>
            <Field label="Terminal Allowance (USD, required)" error={errors.terminalAllowanceUsd} width="w-full lg:w-44">
              <input type="text" readOnly className={`${inputCls} w-full`} value={formatUsd(row.terminalAllowanceUsd ?? 0)} data-testid={tid("terminal")} />
            </Field>
          </>
        )}
        <div className="flex w-full flex-col lg:w-44">
          <Field label="Exchange rate (MMK per USD)" error={errors.exchangeRate}>
            <input
              type="text"
              readOnly
              className={`${inputCls} w-full`}
              value={row.date ? (resolvedRate ? resolvedRate.rate.toLocaleString("en-US") : "Unavailable") : ""}
              placeholder="—"
              data-testid={tid("exchange-rate")}
            />
          </Field>
          <p className="mt-0.5 text-[11px] text-gray-500" data-testid={tid("exchange-rate-caption")}>
            {rateCaption}
          </p>
          {warnings.exchangeRate && !errors.exchangeRate && (
            <p className="mt-0.5 text-[11px] text-amber-700" data-testid={tid("exchange-rate-warning")}>
              ⚠ {warnings.exchangeRate}
            </p>
          )}
        </div>
        <Field label="Purpose of travel" error={errors.purpose} width="w-full lg:w-56">
          <textarea
            rows={3}
            className={`${inputCls} w-full resize-y`}
            value={row.purpose}
            onChange={(e) => set("purpose", e.target.value)}
            data-testid={tid("purpose")}
          />
        </Field>
        <Field label="IPO Number (optional)" width="w-full lg:w-32">
          <input type="text" className={`${inputCls} w-full`} value={row.ipoNumber} onChange={(e) => set("ipoNumber", e.target.value)} data-testid={tid("ipo")} />
        </Field>
        <Field label="Remark (optional)" width="w-full lg:w-40">
          <input type="text" className={`${inputCls} w-full`} value={row.remark} onChange={(e) => set("remark", e.target.value)} data-testid={tid("remark")} />
        </Field>
      </div>
      <p className="mt-1 text-xs text-gray-600" data-testid={tid("computed")}>
        Total Per-diem: <strong>{formatUsd(perDiemUsd)} USD</strong> · Total Amount: <strong>{formatMmk(amountMmk)} MMK</strong>
      </p>
    </div>
  );
}
