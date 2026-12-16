/** Prefix for titles the bridge gives to newly created WeChat Sessions. */
export const WEIXIN_SESSION_TITLE_PREFIX = "MOSS";

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * Recognizable, timestamped title for a new WeChat Session, e.g.
 * `MOSS-2026-12-16-12:30:00`. Uses the host's local time.
 */
export function weixinSessionTitle(now: Date = new Date()): string {
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  return `${WEIXIN_SESSION_TITLE_PREFIX}-${date}-${time}`;
}
