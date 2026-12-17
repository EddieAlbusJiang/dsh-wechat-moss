/** Bot control commands accepted from the authenticated WeChat user. */
export type BotCommand =
  | { kind: "export"; filename?: string }
  | { kind: "compact"; instruction?: string }
  | { kind: "init"; instruction?: string }
  | { kind: "clear" }
  | { kind: "help" };

/** Usage lines listed by the /help command. */
const COMMAND_USAGE = [
  "- /export [文件名]：导出当前对话历史",
  "- /compact [提示词]：导出并压缩上下文，开启新对话",
  "- /init [提示词]：开启新对话，发送初始提示词（initPrompt.md），可再附提示词",
  "- /clear：开启一个空的新对话（不发送初始提示词）",
  "- /help：列出可用指令",
  "- /echo [内容]：回显内容并附通道耗时",
  "- /toggle-debug：开关全链路耗时统计",
];

/** Marker that prefixes every command reply so it is distinct from agent replies. */
export const COMMAND_MARKER = "■";

/** Prefix one command reply with the shared marker. */
export function commandReply(text: string): string {
  return `${COMMAND_MARKER} ${text}`;
}

/**
 * Parse a WeChat command. Unknown slash commands and commands with unexpected
 * arguments return undefined; the bridge replies with a usage hint for them
 * instead of forwarding the message to the agent.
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
    case "help":
      return rest ? undefined : { kind: "help" };
    default:
      return undefined;
  }
}

/**
 * Every message that starts with "/" is treated as a command. Unknown commands
 * and commands with malformed arguments are answered with a one-line rejection
 * and never reach the agent.
 */
export function unknownCommandReply(text: string): string {
  const token = text.trim().split(/\s+/)[0] ?? "";
  const shown = token.length > 40 ? `${token.slice(0, 40)}…` : token;
  return `未识别或参数不正确的指令：${shown}`;
}

/** Reply for /help: the list of commands available from WeChat. */
export function helpReply(): string {
  return ["可用指令：", ...COMMAND_USAGE].join("\n");
}
