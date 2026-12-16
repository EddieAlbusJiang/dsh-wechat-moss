/**
 * Compatibility implementation of OpenClaw's default account-id normalizer.
 *
 * WeChat account ids arrive as `hex@im.bot`; the upstream channel stores them
 * in file names as `hex-im-bot`. Keep that transformation and make arbitrary
 * configured ids safe for a single path segment.
 */
export function normalizeAccountId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/@/g, "-")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}
