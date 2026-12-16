/** Bot control commands accepted from the authenticated WeChat user. */
export type BotCommand =
  | { kind: "export"; filename?: string }
  | { kind: "compact"; instruction?: string }
  | { kind: "init"; instruction?: string }
  | { kind: "clear" };

/**
 * Parse a WeChat command. Unknown slash commands and commands with unexpected
 * arguments are left for the ordinary agent path.
 */
export function parseBotCommand(text: string): BotCommand | undefined {
  const trimmed = text.trim();
  const match = /^\/([A-Za-z][A-Za-z0-9-]*)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return undefined;
  const name = match[1].toLowerCase();
  const rest = (match[2] ?? "").trim();
  switch (name) {
    case "export":
      return { kind: "export", ...(rest ? { filename: rest } : {}) };
    case "compact":
      return { kind: "compact", ...(rest ? { instruction: rest } : {}) };
    case "init":
      return { kind: "init", ...(rest ? { instruction: rest } : {}) };
    case "clear":
      return rest ? undefined : { kind: "clear" };
    default:
      return undefined;
  }
}
