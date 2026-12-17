// Helpers for log lines that must not carry personal data.
//
// Logs never contain names, email addresses, subjects or file names (file names and blob URLs can
// contain the traveller's name). Log file numbers, sizes and statuses instead. Error text that
// comes from outside (Graph, Vercel Blob, OpenAI) goes through redact() first.

const MAX_DETAIL_CHARS = 300;

/** Removes URLs, email addresses and quoted text (Graph and others quote names, file names and
 * subjects) from outside error text, and shortens it. */
export function redact(text: string, max = MAX_DETAIL_CHARS): string {
  const clean = text
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/"[^"]*"|'[^']*'|\u201C[^\u201D]*\u201D|\u2018[^\u2019]*\u2019/g, "[quoted]")
    .replace(/[^\s@"'<>(),;:[\]]+@[^\s@"'<>(),;:[\]]+\.[a-z]{2,}/gi, "[email]")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}

/** An error for the log: its name, its redacted message and the code location (stack frames). */
export function errorSummary(e: unknown): string {
  if (!(e instanceof Error)) return "unknown error";
  const frames = (e.stack ?? "").split("\n").filter((l) => l.trimStart().startsWith("at ")).slice(0, 5).join("\n");
  return `${e.name}: ${redact(e.message)}${frames ? `\n${frames}` : ""}`;
}

/** Graph's error as "code=... request-id=...". Graph's message text is never logged: it can echo
 * recipients, attachment names or subjects without quotes, which no pattern can reliably remove.
 * The code (e.g. ErrorInvalidRecipients) says what went wrong, and the request id lets Microsoft
 * support find the call. */
export async function graphErrorDetail(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const body = JSON.parse(text) as {
      error?: { code?: string; innerError?: Record<string, unknown> } | string;
      error_codes?: number[];
      correlation_id?: string;
    };
    const safeToken = (v: unknown) => (typeof v === "string" && /^[\w.-]{1,100}$/.test(v) ? v : "?");
    if (typeof body.error === "object" && body.error) {
      return `code=${safeToken(body.error.code)} request-id=${safeToken(body.error.innerError?.["request-id"])}`;
    }
    // Token endpoint (Entra ID): error is a short code; error_codes are AADSTS numbers.
    if (typeof body.error === "string") {
      return `code=${safeToken(body.error)} aadsts=${(body.error_codes ?? []).join(",") || "?"} correlation-id=${safeToken(body.correlation_id)}`;
    }
  } catch {
    // not JSON
  }
  return `non-JSON body (${text.length} chars)`;
}
