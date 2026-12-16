import path from "node:path";

import { resolveStateDir } from "../vendor/openclaw-weixin/src/storage/state-dir.js";

/** Temporary files of the bridge live with its other state. */
export function resolvePreferredOpenClawTmpDir(): string {
  return path.join(resolveStateDir(), "tmp");
}
