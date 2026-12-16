// @ts-nocheck
import os from "node:os";
import path from "node:path";

/**
 * Resolve the persistent state directory of the vendored WeChat transport.
 *
 * The upstream channel stores its state under `$OPENCLAW_STATE_DIR` or
 * `~/.openclaw`. Those locations belong to OpenClaw installations; this fork
 * runs inside a DSH plugin, so it keeps credentials, sync cursors, quote
 * caches, and logs under the DSH home instead.
 */
export function resolveStateDir(): string {
  const explicit = process.env.DSH_WEIXIN_STATE_DIR?.trim();
  if (explicit) return explicit;
  const dshHome =
    process.env.DSH_HOME?.trim() || path.join(os.homedir(), ".dsh");
  return path.join(dshHome, "weixin");
}
