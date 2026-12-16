import fs from "node:fs";
import path from "node:path";

export interface BridgeLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  debug?(message: string): void;
}

function redactForLog(text: string): string {
  return text
    .replace(
      /([?&](?:token|qrcode|context_token|api_key|apikey|key|code)=)[^&\s]+/gi,
      "$1[redacted]",
    )
    .replace(/(Bearer\s+)\S+/gi, "$1[redacted]")
    .replace(/\b[a-f0-9]{32,}\b/gi, "[redacted]");
}

/**
 * Use the DSH Host logger when present and fall back to the process console in
 * a standalone login or test process. When a log file is supplied, every
 * message is also appended there so bridge failures can be diagnosed without
 * attaching to the DSH process terminal.
 */
export function makeLogger(base: unknown, filePath?: string): BridgeLogger {
  const logger = base as
    | {
        info?: (message: string) => void;
        warn?: (message: string) => void;
        error?: (message: string) => void;
        debug?: (message: string) => void;
      }
    | undefined;
  const write = (
    level: "info" | "warn" | "error" | "debug",
    message: string,
  ): void => {
    const text = `[dsh-wechat-moss] ${message}`;
    if (filePath) {
      try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.appendFileSync(
          filePath,
          `${new Date().toISOString()} ${level.toUpperCase()} ${redactForLog(message)}\n`,
          "utf8",
        );
      } catch {
        // Logging must never prevent the bridge from running.
      }
    }
    const fn = logger?.[level];
    if (typeof fn === "function") {
      try {
        fn.call(logger, text);
        return;
      } catch {
        // Fall through to the console.
      }
    }
    if (level === "error") console.error(text);
    else if (level === "warn") console.warn(text);
    else if (level === "debug") {
      if (process.env.DSH_WEIXIN_DEBUG === "1") console.debug(text);
    } else console.info(text);
  };
  return {
    info: (message) => write("info", message),
    warn: (message) => write("warn", message),
    error: (message) => write("error", message),
    debug: (message) => write("debug", message),
  };
}
