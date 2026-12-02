import { NextResponse } from "next/server";
import { parseMmkHistoryHtml, UN_HISTORY_URL } from "@/lib/travel/un-rates-cache";

// Outage monitor ONLY -- never feeds rates into the app. treasury.un.org's xsql endpoints have been
// returning a SQL Server "Connection could not be established" page instead of rates (see
// un-rates-cache.ts); this daily job (Vercel Cron, see vercel.json) makes ONE request to the same
// endpoint and, if it gets real MMK rows back, logs it and sends a Telegram alert so someone knows
// the live fetch should be working again. It reuses the app's own parser, so "UP" here means
// exactly "the app's live fetch would find rates". It alerts on every daily run while UN is up --
// remove this job from vercel.json once the alert has been seen and acted on.
//
// Separate, longer timeout than the app's 8s on purpose: the outage page takes ~16s to come back,
// and the full response is more informative in the log than an abort.

export const runtime = "nodejs";
export const maxDuration = 60;

const MONITOR_TIMEOUT_MS = 40_000;

function snippet(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 200 ? `${flat.slice(0, 200)}…` : flat;
}

/** Best-effort: a missing config or failed send is logged, never thrown -- the check itself already succeeded. */
async function sendTelegram(text: string): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    console.error("[un-rates-monitor] telegram not sent: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set");
    return false;
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      // Never log the URL (it contains the bot token) -- status + Telegram's own description only.
      const body = (await res.json().catch(() => null)) as { description?: string } | null;
      console.error(`[un-rates-monitor] telegram send failed status=${res.status} description=${body?.description ?? "?"}`);
      return false;
    }
    return true;
  } catch (e) {
    console.error(`[un-rates-monitor] telegram send failed: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
    return false;
  }
}

export async function GET(request: Request): Promise<NextResponse> {
  const authHeader = request.headers.get("authorization");
  if (!process.env.CRON_SECRET || authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const startedAt = Date.now();
  let httpStatus: number | null = null;
  let body = "";
  let fetchError: string | null = null;
  try {
    const res = await fetch(UN_HISTORY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ INdtmFROM: "", INstrRATECODE: "MMK" }).toString(),
      signal: AbortSignal.timeout(MONITOR_TIMEOUT_MS),
      cache: "no-store",
    });
    httpStatus = res.status;
    body = await res.text();
  } catch (e) {
    fetchError = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  }
  const elapsedMs = Date.now() - startedAt;

  const rates = httpStatus !== null && httpStatus >= 200 && httpStatus < 300 ? parseMmkHistoryHtml(body) : [];
  const up = rates.length > 0;

  if (!up) {
    console.log(
      `[un-rates-monitor] status=down endpoint=${UN_HISTORY_URL} http=${httpStatus ?? "none"} elapsedMs=${elapsedMs} ` +
        (fetchError ? `error="${fetchError}"` : `body="${snippet(body)}"`),
    );
    return NextResponse.json({ up: false, httpStatus, elapsedMs, error: fetchError });
  }

  const newest = rates[0];
  console.log(
    `[un-rates-monitor] status=UP endpoint=${UN_HISTORY_URL} http=${httpStatus} elapsedMs=${elapsedMs} ` +
      `mmkRows=${rates.length} newest=${newest.rate}@${newest.effectiveDate} -- UN rate service appears to be BACK UP`,
  );
  const telegramSent = await sendTelegram(
    `🟢 UN rate service appears to be back up\n` +
      `xsqlHistory.php returned ${rates.length} MMK rows; newest: ${newest.rate.toLocaleString("en-US")} effective ${newest.effectiveDate}.\n` +
      `Geneva Travel portal should pick up live rates again. Check the stale banner is gone, then remove the un-rates-monitor cron from vercel.json.`,
  );
  return NextResponse.json({ up: true, httpStatus, elapsedMs, mmkRows: rates.length, newest, telegramSent });
}
