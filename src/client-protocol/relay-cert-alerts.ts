import { z } from "zod";
import { routeLabelSchema, routeUrlSchema } from "./routes.js";

export const RELAY_CERT_ALERTS_CAPABILITY = "relay.cert-alerts.v1";
export const RELAY_CERT_ALERTS_PATH = "/api/network/relay-cert-alerts";
export const RELAY_CERT_ALERT_CONVERSATION_ID = "host_relay_cert";

export const RELAY_CERT_WARNING_HOURS = 48;
export const RELAY_CERT_IMMINENT_HOURS = 12;

const alertIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);

export const relayCertAlertStatusSchema = z.enum([
  "expiring",
  "imminent",
  "expired",
  "unreachable",
  "identity_mismatch",
]);
export type RelayCertAlertStatus = z.infer<typeof relayCertAlertStatusSchema>;

const relayCertAlertItemSchema = z.object({
  id: alertIdSchema,
  incidentId: alertIdSchema,
  routeUrl: routeUrlSchema,
  routeName: z.enum(["VPS", "Cloudflare"]),
  label: routeLabelSchema.optional(),
  hostName: z.string().trim().min(1).max(64),
  status: relayCertAlertStatusSchema,
  expiresAt: z.string().datetime().optional(),
  fingerprint256: z.string().min(1).max(128).optional(),
  checkedAt: z.number().int().nonnegative(),
  errorCode: z.string().min(1).max(64).optional(),
});

export const relayCertAlertSchema = relayCertAlertItemSchema.strict();
export type RelayCertAlert = z.infer<typeof relayCertAlertSchema>;

/** Tolerant client-side alert list parser: strips future extra fields on known
 * alerts and drops unrecognized/malformed entries one by one so a newer Host
 * never breaks an older App's `ready` handshake or live alert stream. */
export function parseRelayCertAlertsLenient(raw: unknown): RelayCertAlert[] {
  if (!Array.isArray(raw)) return [];
  const valid: RelayCertAlert[] = [];
  for (const item of raw.slice(0, 16)) {
    const parsed = relayCertAlertItemSchema.safeParse(item);
    if (parsed.success) valid.push(parsed.data);
  }
  return valid;
}

export const relayCertAlertsViewSchema = z.object({
  alerts: z.array(relayCertAlertSchema).max(16),
}).strict();
export type RelayCertAlertsView = z.infer<typeof relayCertAlertsViewSchema>;

function clipUtf16(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  let head = value.slice(0, maxLength - 1);
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  return head.trimEnd() + "…";
}

function sanitizeHeaderSegment(value: string, maxLength: number): string {
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/[「」]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return clipUtf16(cleaned || "TaroBird", maxLength);
}

/** Format an ISO-8601 expiry timestamp into a readable local date/time string.
 * Falls back safely if the caller supplies an invalid timezone. */
export function formatRelayCertExpiryLocal(expiresAt: string, locale = "zh-CN", timeZone?: string): string {
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms)) return expiresAt;
  const date = new Date(ms);
  const options: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    ...(timeZone ? { timeZone } : {}),
  };
  try {
    return new Intl.DateTimeFormat(locale, options).format(date);
  } catch {
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(date);
  }
}

/** Format a bounded 2-line push body compatible with APNs, FCM, UnifiedPush,
 * and already-installed Android NotificationMessage preview validation. */
export function formatRelayCertPushBody(alert: RelayCertAlert, timeZone?: string): string {
  const host = sanitizeHeaderSegment(alert.hostName, 48);
  const route = sanitizeHeaderSegment(alert.label || alert.routeName, 20);
  const line1 = `「${host}」`;
  const expiry = alert.expiresAt ? formatRelayCertExpiryLocal(alert.expiresAt, "zh-CN", timeZone) : undefined;
  let line2: string;
  if (alert.status === "expired") {
    line2 = expiry
      ? `待处理：${route} 公共中转证书已于 ${expiry} 过期，请检查续期与中转实际下发证书。`
      : `待处理：${route} 公共中转证书已过期，请检查续期与中转实际下发证书。`;
  } else if (alert.status === "imminent") {
    line2 = expiry
      ? `待处理：紧急！${route} 公共中转证书即将于 ${expiry} 过期，请立即检查续期与中转下发证书。`
      : `待处理：紧急！${route} 公共中转证书即将过期，请立即检查续期与中转下发证书。`;
  } else if (alert.status === "identity_mismatch") {
    line2 = `待处理：${route} 公共中转端点返回了非本机身份，请检查中转与证书配置。`;
  } else {
    line2 = expiry
      ? `待处理：${route} 公共中转证书将于 ${expiry} 过期，请检查续期与中转实际下发证书。`
      : `待处理：${route} 公共中转证书临近过期，请检查续期与中转实际下发证书。`;
  }
  const budget = Math.max(24, 200 - line1.length - 1);
  return `${line1}\n${clipUtf16(line2, budget)}`;
}
