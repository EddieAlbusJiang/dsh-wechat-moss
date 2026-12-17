import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { BridgeLogger } from "./log.js";

/** Fixed name of the Markdown warm-up prompt loaded by `/init`. */
export const INIT_PROMPT_FILENAME = "initPrompt.md";

const PACKAGE_NAME = "dsh-wechat-moss";

/**
 * Find the installed plugin package root by walking up from this module until a
 * package.json named `dsh-wechat-moss` is found. This works both from the
 * bundled `dist/index.js` and from the compiled test tree.
 */
export function findPackageRoot(
  start: string = path.dirname(fileURLToPath(import.meta.url)),
): string {
  let directory = path.resolve(start);
  for (;;) {
    try {
      const manifest = JSON.parse(
        readFileSync(path.join(directory, "package.json"), "utf8"),
      ) as { name?: string };
      if (manifest?.name === PACKAGE_NAME) return directory;
    } catch {
      // Not a readable package manifest; keep walking up.
    }
    const parent = path.dirname(directory);
    if (parent === directory) return path.resolve(start);
    directory = parent;
  }
}

/** Resolve the configured init prompt path; relative paths use the package root. */
export function resolveInitPromptPath(
  configured: string,
  root: string = findPackageRoot(),
): string {
  return path.isAbsolute(configured) ? configured : path.resolve(root, configured);
}

/**
 * Join the warm-up prompt with an optional `/init` instruction. The prompt
 * comes first; a provided instruction follows after a blank line.
 */
export function composeInitMessage(
  initPrompt: string | undefined,
  instruction: string | undefined,
): string | undefined {
  const prompt = initPrompt?.trim();
  const extra = instruction?.trim();
  if (prompt && extra) return `${prompt}\n\n${extra}`;
  return prompt || extra || undefined;
}

/**
 * Read the warm-up prompt from disk for one `/init`. The file is read on every
 * call so edits take effect without reloading the plugin. A missing, empty, or
 * unreadable file is logged and reported as "no prompt", so `/init` falls back
 * to a plain reset.
 */
export async function loadInitPrompt(
  configured: string | null | undefined,
  log: BridgeLogger,
  root: string = findPackageRoot(),
): Promise<string | undefined> {
  if (!configured) return undefined;
  const filePath = resolveInitPromptPath(configured, root);
  try {
    const text = (await fs.readFile(filePath, "utf8")).trim();
    if (!text) {
      log.warn(`initial prompt file is empty: ${filePath}; /init continues without it`);
      return undefined;
    }
    log.info(`loaded initial prompt from ${filePath} (${text.length} chars)`);
    return text;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn(
      `could not read initial prompt file ${filePath}: ${message}; /init continues without it`,
    );
    return undefined;
  }
}
