const ALLOWED_WEB_PUSH_EXACT_HOSTS = new Set([
  "fcm.googleapis.com",
  "android.googleapis.com",
  "updates.push.services.mozilla.com",
  "web.push.apple.com",
]);

const ALLOWED_WEB_PUSH_SUFFIXES = [
  ".push.services.mozilla.com",
  ".push.apple.com",
  ".notify.windows.com",
  ".webpush.google.com",
  ".push.samsungosp.com",
  ".push.opera.com",
];

/**
 * Validates that a Web Push subscription endpoint is a legitimate HTTPS browser push service
 * URL (FCM, Mozilla, APNs, WNS, Samsung, Opera) and never an internal/arbitrary SSRF target.
 */
export function isAllowedWebPushEndpoint(rawUrl: unknown): boolean {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port && parsed.port !== "443") return false;
    const host = parsed.hostname.toLowerCase();
    if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
      return false;
    }
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) {
      return false;
    }
    if (ALLOWED_WEB_PUSH_EXACT_HOSTS.has(host)) return true;
    return ALLOWED_WEB_PUSH_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
  } catch {
    return false;
  }
}
