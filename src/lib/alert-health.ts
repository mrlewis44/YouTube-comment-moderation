// Google Chat alert health. notify.ts never throws into ingestion, which also
// meant a broken webhook failed silently. Every real send attempt now goes
// through notifyAndRecord: it logs the outcome to Vercel's runtime logs and
// stores the last success and last failure in app_settings, so the dashboard
// can warn when alerts are not reaching Google Chat.

import { notifyOpportunity, sendChatText, type OpportunityNotice } from "./notify";
import { getSetting, setSetting } from "./settings";

export const ALERT_LAST_OK_AT = "chat_alert_last_ok_at";
export const ALERT_LAST_ERROR = "chat_alert_last_error";
export const ALERT_LAST_ERROR_AT = "chat_alert_last_error_at";

export type AlertOutcome = { sent: boolean; reason?: string; attempted: boolean };

/** A result that means the comment qualified but the card did not go out. */
export function isAlertFailure(o: { sent: boolean; reason?: string }): boolean {
  return !o.sent && o.reason !== "below threshold";
}

export async function notifyAndRecord(n: OpportunityNotice, by = "system"): Promise<AlertOutcome> {
  const outcome = await notifyOpportunity(n);
  const tag = `[chat alert] ${n.channel} comment=${n.platformCommentId} ${n.opportunityType}:${n.opportunityScore.toFixed(2)}`;
  if (outcome.sent) {
    console.log(`${tag} sent`);
    await safeSet(ALERT_LAST_OK_AT, new Date().toISOString(), by);
    return { ...outcome, attempted: true };
  }
  if (isAlertFailure(outcome)) {
    console.error(`${tag} NOT SENT: ${outcome.reason}`);
    await safeSet(ALERT_LAST_ERROR, outcome.reason ?? "send failed", by);
    await safeSet(ALERT_LAST_ERROR_AT, new Date().toISOString(), by);
    return { ...outcome, attempted: true };
  }
  return { ...outcome, attempted: false };
}

async function safeSet(key: string, value: string, by: string) {
  try {
    await setSetting(key, value, by);
  } catch (err) {
    console.error(`[chat alert] could not record ${key}: ${err instanceof Error ? err.message : err}`);
  }
}

export type AlertHealth = {
  webhookConfigured: boolean;
  lastOkAt: string | null;
  lastError: string | null; // only when newer than the last success
  lastErrorAt: string | null;
};

export async function loadAlertHealth(webhookConfigured: boolean): Promise<AlertHealth | null> {
  try {
    const [okAt, err, errAt] = await Promise.all([
      getSetting(ALERT_LAST_OK_AT),
      getSetting(ALERT_LAST_ERROR),
      getSetting(ALERT_LAST_ERROR_AT),
    ]);
    const errIsCurrent = !!errAt && (!okAt || errAt > okAt);
    return {
      webhookConfigured,
      lastOkAt: okAt,
      lastError: errIsCurrent ? err : null,
      lastErrorAt: errIsCurrent ? errAt : null,
    };
  } catch {
    return null;
  }
}

// ------------------------------------------------------- triage blocked notice
//
// When Claude refuses every call (out of credit, bad key), new comments are
// stored but never categorized, and the queue only shows categorized ones. In
// December 2026 that froze the queue for 8 days without anyone knowing. Now a
// sync that hits a fatal Claude error posts to Google Chat (at most every
// 6 hours), and the first good sync afterwards posts that it is working again.

export const TRIAGE_BLOCKED_SINCE = "triage_blocked_since";
export const TRIAGE_BLOCKED_ALERT_AT = "triage_blocked_alert_at";
const TRIAGE_ALERT_EVERY_MS = 6 * 60 * 60 * 1000;
const APP_URL = "https://you-tube-comment-moderation.vercel.app";

export async function noteTriageHealth(fatal: string | null, waiting: number): Promise<void> {
  try {
    const since = await getSetting(TRIAGE_BLOCKED_SINCE);
    if (fatal) {
      const now = new Date();
      if (!since) await setSetting(TRIAGE_BLOCKED_SINCE, now.toISOString(), "system");
      const last = await getSetting(TRIAGE_BLOCKED_ALERT_AT);
      if (last && now.getTime() - Date.parse(last) < TRIAGE_ALERT_EVERY_MS) return;
      const r = await sendChatText(
        `⚠️ Comment Copilot is stuck: ${fatal} New YouTube comments are being saved but will not show in the queue until this is fixed. ${waiting} waiting. ${APP_URL}`,
      );
      console.error(`[triage blocked] ${fatal} waiting=${waiting} chat=${r.sent ? "sent" : r.reason}`);
      if (r.sent) await setSetting(TRIAGE_BLOCKED_ALERT_AT, now.toISOString(), "system");
      return;
    }
    if (since) {
      const r = await sendChatText(`✅ Comment Copilot is sorting comments again. The queue is catching up. ${APP_URL}`);
      console.log(`[triage blocked] cleared (blocked since ${since}) chat=${r.sent ? "sent" : r.reason}`);
      await setSetting(TRIAGE_BLOCKED_SINCE, "", "system");
      await setSetting(TRIAGE_BLOCKED_ALERT_AT, "", "system");
    }
  } catch (err) {
    console.error(`[triage blocked] could not record: ${err instanceof Error ? err.message : err}`);
  }
}

/** When triage has been blocked since (ISO), or null when it is working. */
export async function loadTriageBlockedSince(): Promise<string | null> {
  try {
    return (await getSetting(TRIAGE_BLOCKED_SINCE)) || null;
  } catch {
    return null;
  }
}
