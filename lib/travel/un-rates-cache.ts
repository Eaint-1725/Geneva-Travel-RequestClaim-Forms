import { promises as fs } from "fs";
import path from "path";
import { STALE_AFTER_MS, type UnRate, type UnRatesPayload, type UnRatesSource } from "./un-rates";

// Server-only: talks to the filesystem and the UN Treasury site. Phase 2 can swap the
// readCacheFile/writeCacheFile pair for a database read/write without touching getUnRates'
// callers (the /api/exchange-rate route and, indirectly, the Travel Request page).

const CACHE_PATH = path.join(process.cwd(), "data", "un-rates.json");
// Stopgap for UN Treasury outages: hand-entered dated rates, merged into whatever the UN fetch
// (or the fallback file) returns. Tracked in git and read-only at runtime -- adding a rate means
// editing this file, committing, and redeploying. See the file's own _comment for the format.
const MANUAL_PATH = path.join(process.cwd(), "data", "un-rates-manual.json");
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;
export const UN_HISTORY_URL = "https://treasury.un.org/operationalrates/xsqlHistory.php";

// Process-level memo so an outage doesn't cost every page load / claim action the full
// FETCH_TIMEOUT_MS. A failed attempt is retried at most every FAILURE_RETRY_MS per warm server
// instance; a successful one is kept for MAX_AGE_MS, same as the file cache (which can't be
// written on Vercel's read-only filesystem, so without this a live success would be re-fetched on
// every request too). A cold start begins with an empty memo, so it always tries once.
const FAILURE_RETRY_MS = 5 * 60 * 1000;
let memo: { payload: UnRatesPayload; expiresAt: number } | null = null;
let inFlight: Promise<UnRatesPayload> | null = null;

interface CacheFile {
  fetchedAt: string;
  rates: UnRate[];
}

type FailureReason = "timeout" | "http" | "no-rows" | "network";

/** A failure we detected ourselves (as opposed to fetch throwing), carrying its reason code. */
class UnFetchError extends Error {
  constructor(
    readonly reason: Extract<FailureReason, "http" | "no-rows">,
    message: string,
    /** Extra detail for the server log only -- never sent to the browser. */
    readonly logDetail: string,
  ) {
    super(message);
  }
}

async function readCacheFile(): Promise<CacheFile | null> {
  try {
    const raw = await fs.readFile(CACHE_PATH, "utf8");
    const parsed = JSON.parse(raw) as CacheFile;
    if (!Array.isArray(parsed.rates) || typeof parsed.fetchedAt !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

async function writeCacheFile(cache: CacheFile): Promise<void> {
  try {
    await fs.mkdir(path.dirname(CACHE_PATH), { recursive: true });
    await fs.writeFile(CACHE_PATH, JSON.stringify(cache, null, 2), "utf8");
  } catch {
    // Best-effort cache -- e.g. a read-only filesystem on a serverless host must never fail the request.
  }
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Hand-entered rates; a missing file means none. Malformed entries are skipped and logged, never thrown. */
async function readManualRates(): Promise<UnRate[]> {
  let raw: string;
  try {
    raw = await fs.readFile(MANUAL_PATH, "utf8");
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as { rates?: unknown };
    if (!Array.isArray(parsed.rates)) {
      console.error(`[un-rates] manual rates file ignored: "rates" is not an array (${MANUAL_PATH})`);
      return [];
    }
    const rates: UnRate[] = [];
    for (const entry of parsed.rates as Array<Record<string, unknown>>) {
      const { rate, effectiveDate } = entry ?? {};
      if (typeof rate === "number" && Number.isFinite(rate) && rate > 0 && typeof effectiveDate === "string" && DATE_RE.test(effectiveDate)) {
        rates.push({ rate, effectiveDate, manual: true });
      } else {
        console.error(`[un-rates] manual rate entry skipped (needs a positive "rate" and "effectiveDate" as YYYY-MM-DD): ${JSON.stringify(entry)}`);
      }
    }
    return rates;
  } catch (err) {
    console.error(`[un-rates] manual rates file ignored: invalid JSON (${MANUAL_PATH})`, err);
    return [];
  }
}

function sortNewestFirst(rates: UnRate[]): UnRate[] {
  return rates.sort((a, b) => (a.effectiveDate < b.effectiveDate ? 1 : a.effectiveDate > b.effectiveDate ? -1 : 0));
}

/** UN rates win over a manual entry with the same effective date -- manual is only ever a gap-filler. */
function mergeManual(unRates: UnRate[], manual: UnRate[]): UnRate[] {
  const byDate = new Map<string, UnRate>();
  for (const r of manual) byDate.set(r.effectiveDate, r);
  for (const r of unRates) byDate.set(r.effectiveDate, r);
  return sortNewestFirst([...byDate.values()]);
}

const MONTHS: Record<string, string> = {
  Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06",
  Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12",
};

function parseUnDate(text: string): string | null {
  const m = /(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})/.exec(text.trim());
  if (!m) return null;
  const [, day, mon, year] = m;
  const mm = MONTHS[mon];
  if (!mm) return null;
  return `${year}-${mm}-${day.padStart(2, "0")}`;
}

/** Parses the <table> HTML fragment returned by xsqlHistory.php for INstrRATECODE=MMK. */
export function parseMmkHistoryHtml(html: string): UnRate[] {
  const rates: UnRate[] = [];
  const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRe.exec(html)) !== null) {
    const cells = [...rowMatch[1].matchAll(/<td[^>]*>([^<]*)<\/td>/gi)].map((c) => c[1].trim());
    if (cells.length < 3 || cells[0] !== "MMK") continue;
    const rate = Number.parseFloat(cells[1]);
    const effectiveDate = parseUnDate(cells[2]);
    if (Number.isFinite(rate) && effectiveDate) rates.push({ rate, effectiveDate });
  }
  return sortNewestFirst(rates);
}

/** First ~200 chars of a response body, whitespace collapsed -- enough to recognise e.g. UN's SQL error page in the log. */
function snippet(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 200 ? `${flat.slice(0, 200)}…` : flat;
}

async function fetchFromUN(): Promise<UnRate[]> {
  const res = await fetch(UN_HISTORY_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ INdtmFROM: "", INstrRATECODE: "MMK" }).toString(),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const html = await res.text();
  if (!res.ok) throw new UnFetchError("http", `UN treasury responded ${res.status}`, `status=${res.status} body="${snippet(html)}"`);
  const rates = parseMmkHistoryHtml(html);
  if (rates.length === 0) {
    throw new UnFetchError("no-rows", "No MMK rows found in the UN treasury response", `status=${res.status} body="${snippet(html)}"`);
  }
  return rates;
}

/** Turns whatever fetchFromUN threw into a reason code, a browser-safe message, and log detail. */
function describeFailure(err: unknown): { reason: FailureReason; message: string; logDetail: string } {
  if (err instanceof UnFetchError) return { reason: err.reason, message: err.message, logDetail: err.logDetail };
  const e = err instanceof Error ? err : new Error(String(err));
  if (e.name === "TimeoutError" || e.name === "AbortError") {
    return { reason: "timeout", message: `UN treasury did not respond within ${FETCH_TIMEOUT_MS / 1000}s`, logDetail: `${e.name}: ${e.message}` };
  }
  // Node's fetch reports DNS/TLS/connection failures as TypeError("fetch failed") with the real cause attached.
  const cause = (e as Error & { cause?: { code?: string; message?: string } }).cause;
  const causeText = cause ? ` cause=${cause.code ?? ""} ${cause.message ?? ""}`.trimEnd() : "";
  return { reason: "network", message: "Couldn't reach UN treasury", logDetail: `${e.name}: ${e.message}${causeText}` };
}

function buildPayload(unRates: UnRate[], fetchedAt: string | null, source: UnRatesSource, manual: UnRate[], error?: string): UnRatesPayload {
  const stale = source !== "live" && (fetchedAt === null || Date.now() - Date.parse(fetchedAt) > STALE_AFTER_MS);
  const payload: UnRatesPayload = { rates: mergeManual(unRates, manual), fetchedAt, source, stale };
  if (error) payload.error = error;
  return payload;
}

async function loadUnRates(forceRefresh: boolean): Promise<UnRatesPayload> {
  const [cached, manual] = await Promise.all([readCacheFile(), readManualRates()]);
  const isFresh = cached !== null && Date.now() - Date.parse(cached.fetchedAt) < MAX_AGE_MS;

  if (!forceRefresh && isFresh && cached) {
    return buildPayload(cached.rates, cached.fetchedAt, "cache", manual);
  }

  const startedAt = Date.now();
  try {
    const rates = await fetchFromUN();
    const fetchedAt = new Date().toISOString();
    await writeCacheFile({ fetchedAt, rates });
    return buildPayload(rates, fetchedAt, "live", manual);
  } catch (err) {
    const failure = describeFailure(err);
    console.error(
      `[un-rates] live fetch failed reason=${failure.reason} endpoint=${UN_HISTORY_URL} elapsedMs=${Date.now() - startedAt} ` +
        `fallback=${cached ? `file(fetchedAt=${cached.fetchedAt})` : "none"} manualRates=${manual.length} detail=${failure.logDetail}`,
    );
    if (cached) return buildPayload(cached.rates, cached.fetchedAt, "cache", manual, failure.message);
    return buildPayload([], null, "none", manual, failure.message);
  }
}

/**
 * The UN rate history (newest first), with any manual stopgap rates merged in. Served from the
 * process-level memo when possible; `forceRefresh` (the pages' "Refresh rate(s)" button) always
 * retries the live fetch. Concurrent non-forced calls share one in-flight attempt.
 */
export async function getUnRates(forceRefresh = false): Promise<UnRatesPayload> {
  if (!forceRefresh) {
    if (memo && Date.now() < memo.expiresAt) return memo.payload;
    if (inFlight) return inFlight;
  }
  const attempt = loadUnRates(forceRefresh);
  inFlight = attempt;
  try {
    const payload = await attempt;
    // Success (live, or a still-fresh file) is good until that data turns MAX_AGE_MS old;
    // a failure is retried after FAILURE_RETRY_MS.
    const expiresAt = payload.error || !payload.fetchedAt ? Date.now() + FAILURE_RETRY_MS : Date.parse(payload.fetchedAt) + MAX_AGE_MS;
    memo = { payload, expiresAt };
    return payload;
  } finally {
    if (inFlight === attempt) inFlight = null;
  }
}
