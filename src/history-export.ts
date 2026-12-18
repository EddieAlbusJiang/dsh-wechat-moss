import fs from "node:fs/promises";
import path from "node:path";

import { getMimeFromFilename } from "./vendor/openclaw-weixin/src/media/mime.js";

export interface HistoryFileRecord {
  name: string;
  mime?: string;
  bytes?: number;
  /** Already formatted size, for example from a tool result. */
  sizeText?: string;
}

export interface HistoryUserMessage {
  time?: number;
  text: string;
  files: HistoryFileRecord[];
}

export interface HistoryAssistantMessage {
  time?: number;
  text: string;
}

export interface HistoryTurn {
  turn: number;
  users: HistoryUserMessage[];
  /** Every visible assistant step output, in event order. */
  assistantMessages: HistoryAssistantMessage[];
  filesSent: HistoryFileRecord[];
}

export interface HistoryMeta {
  sessionId: string;
  accountId: string;
  userId: string;
  exportedAt: Date;
}

const ATTACHMENT_MARKER = "[微信附件（本机路径）]";
const MEDIA_LABELS = new Set(["[图片]", "[视频]", "[文件]", "[语音]"]);

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function localDateTime(date: Date): string {
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

function localFileTimestamp(date: Date): string {
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_` +
    `${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function textFromContent(content: readonly any[] | undefined): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

function attachmentRecord(block: any): HistoryFileRecord | undefined {
  const ref = block?.attachment;
  if (!ref || typeof ref !== "object") return undefined;
  const fallback = block.type === "image" ? "图片" : "文件";
  const name =
    typeof ref.name === "string" && ref.name.trim() ? ref.name.trim() : fallback;
  const mime =
    typeof ref.mediaType === "string"
      ? ref.mediaType
      : typeof ref.mimeType === "string"
        ? ref.mimeType
        : undefined;
  const bytes =
    typeof ref.bytes === "number" && Number.isFinite(ref.bytes)
      ? ref.bytes
      : undefined;
  return {
    name,
    ...(mime ? { mime } : {}),
    ...(bytes === undefined ? {} : { bytes }),
  };
}

async function splitAttachmentNotes(text: string): Promise<{
  cleanText: string;
  files: HistoryFileRecord[];
}> {
  const start = text.indexOf(ATTACHMENT_MARKER);
  if (start < 0) return { cleanText: text, files: [] };
  const cleanText = text.slice(0, start).trimEnd();
  const noteText = text.slice(start + ATTACHMENT_MARKER.length);
  const files: HistoryFileRecord[] = [];
  for (const rawLine of noteText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("- ")) continue;
    const match = /^-\s+(.+?):\s+(.+?)(?:\s+\(([^()]*)\))?$/.exec(line);
    if (!match) continue;
    const name = match[1].trim();
    const localPath = match[2].trim();
    const typeText = match[3]?.trim();
    let bytes: number | undefined;
    try {
      const stats = await fs.stat(localPath);
      if (stats.isFile()) bytes = stats.size;
    } catch {
      // The history still records the transfer if the local file later moved.
    }
    let mime =
      typeText && typeText.includes("/") ? typeText : undefined;
    if (!mime) {
      const inferred = getMimeFromFilename(localPath);
      if (inferred !== "application/octet-stream") mime = inferred;
    }
    files.push({
      name,
      ...(mime ? { mime } : {}),
      ...(bytes === undefined ? {} : { bytes }),
    });
  }
  return { cleanText, files };
}

async function userMessageRecord(event: any): Promise<HistoryUserMessage | undefined> {
  const content = event.data?.content;
  if (!Array.isArray(content)) return undefined;
  let text = textFromContent(content);
  const notes = await splitAttachmentNotes(text);
  text = notes.cleanText;
  const files: HistoryFileRecord[] = [];
  const seen = new Set<string>();
  const addFile = (file: HistoryFileRecord): void => {
    const key = `${file.name}\u0000${file.bytes ?? ""}\u0000${file.mime ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    files.push(file);
  };
  for (const block of content) {
    if (block?.type !== "image" && block?.type !== "file") continue;
    const file = attachmentRecord(block);
    if (file) addFile(file);
  }
  for (const file of notes.files) addFile(file);

  text = text.trim();
  if (files.length > 0 && MEDIA_LABELS.has(text)) text = "";
  if (!text && files.length === 0) return undefined;
  return {
    ...(typeof event.time === "number" ? { time: event.time } : {}),
    text,
    files,
  };
}

type PendingFileCall = {
  path?: string;
  caption?: string;
};

type WorkingTurn = HistoryTurn & {
  pendingCalls: Map<string, PendingFileCall>;
};

function finishTurn(turn: WorkingTurn): void {
  // Drop turns that contain no real user prompt (system-only turns).
  if (turn.users.length === 0) return;
}

/**
 * Build the user-visible conversation history from DSH Session events.
 * Reasoning blocks, system reminders, tool-call chatter, and file bytes are
 * deliberately omitted; every visible assistant step output is kept in order,
 * and successful file sends and received attachments are represented by
 * metadata only.
 */
export async function collectHistoryTurns(events: readonly any[]): Promise<HistoryTurn[]> {
  const ordered = [...events].sort((left, right) => Number(left.seq) - Number(right.seq));
  const turns: WorkingTurn[] = [];
  let current: WorkingTurn | undefined;
  let counter = 0;

  const ensureCurrent = (event?: any): WorkingTurn => {
    if (current) return current;
    counter += 1;
    current = {
      turn: Number(event?.data?.turn) || counter,
      users: [],
      assistantMessages: [],
      filesSent: [],
      pendingCalls: new Map(),
    };
    turns.push(current);
    return current;
  };

  for (const event of ordered) {
    switch (event.type) {
      case "turn/start": {
        counter += 1;
        const turn: WorkingTurn = {
          turn: Number(event.data?.turn) || counter,
          users: [],
          assistantMessages: [],
          filesSent: [],
          pendingCalls: new Map(),
        };
        current = turn;
        turns.push(turn);
        break;
      }
      case "user/message": {
        if (event.data?.source?.kind !== "user") break;
        const turn = ensureCurrent(event);
        const user = await userMessageRecord(event);
        if (user) turn.users.push(user);
        break;
      }
      case "assistant/message": {
        if (!current) break;
        const text = textFromContent(event.data?.message?.content);
        if (text.trim()) {
          current.assistantMessages.push({
            text,
            ...(typeof event.time === "number" ? { time: event.time } : {}),
          });
        }
        break;
      }
      case "tool/call": {
        if (!current || event.data?.name !== "weixin_send_file") break;
        let args: any = {};
        try {
          args = JSON.parse(String(event.data?.arguments ?? "{}"));
        } catch {
          args = {};
        }
        const callId = event.data?.callId;
        if (typeof callId === "string") {
          current.pendingCalls.set(callId, {
            ...(typeof args?.path === "string" ? { path: args.path } : {}),
            ...(typeof args?.caption === "string" ? { caption: args.caption } : {}),
          });
        }
        break;
      }
      case "tool/result": {
        if (!current) break;
        const callId = event.data?.toolCallId ?? event.data?.message?.toolCallId;
        if (typeof callId !== "string") break;
        const pending = current.pendingCalls.get(callId);
        if (!pending) break;
        current.pendingCalls.delete(callId);
        if (event.data?.message?.isError === true) break;
        const resultText = textFromContent(event.data?.message?.content).trim();
        const match = /^已发送文件\s+(.+?)（(.+?)）到当前微信会话。$/.exec(resultText);
        const fallbackName = pending.path
          ? path.basename(pending.path)
          : "文件";
        let bytes: number | undefined;
        if (pending.path) {
          try {
            const stats = await fs.stat(pending.path);
            if (stats.isFile()) bytes = stats.size;
          } catch {
            // Keep the record even when the source file was later removed.
          }
        }
        let mime: string | undefined;
        if (pending.path) {
          const inferred = getMimeFromFilename(pending.path);
          if (inferred !== "application/octet-stream") mime = inferred;
        }
        current.filesSent.push({
          name: match?.[1]?.trim() || fallbackName,
          ...(match?.[2] ? { sizeText: match[2] } : {}),
          ...(bytes === undefined ? {} : { bytes }),
          ...(mime ? { mime } : {}),
        });
        break;
      }
      case "turn/end": {
        if (current) finishTurn(current);
        current = undefined;
        break;
      }
      default:
        break;
    }
  }
  if (current) finishTurn(current);
  return turns
    .filter((turn) => turn.users.length > 0)
    .map(({ pendingCalls: _pending, ...turn }) => turn);
}

function formatFile(file: HistoryFileRecord): string {
  const extras = [
    file.mime,
    file.sizeText ??
      (file.bytes === undefined ? undefined : formatBytes(file.bytes)),
  ].filter((value): value is string => Boolean(value));
  return extras.length > 0 ? `${file.name}（${extras.join("，")}）` : file.name;
}

function fileLines(files: readonly HistoryFileRecord[]): string[] {
  return files.map((file) => `- ${formatFile(file)}`);
}

/**
 * Format one downloadable Markdown document. File contents and reasoning
 * traces are never present; only user prompts, every visible DSH step reply,
 * and transfer metadata are rendered.
 */
export function renderHistoryMarkdown(
  turns: readonly HistoryTurn[],
  meta: HistoryMeta,
): string {
  const blocks: string[] = [];
  blocks.push("# 微信对话历史");
  blocks.push(
    [
      `- 导出时间：${localDateTime(meta.exportedAt)}`,
      `- DSH 会话：\`${meta.sessionId}\``,
      `- 机器人账号：${meta.accountId}`,
      `- 微信用户：${meta.userId}`,
      `- 对话轮次：${turns.length}`,
      "",
      "本文档只记录用户提示、每步 DSH 回复和文件收发记录，不包含思考过程或文件内容。",
    ].join("\n"),
  );

  turns.forEach((turn, index) => {
    if (index > 0) blocks.push("---");
    blocks.push(`## 第 ${index + 1} 轮`);
    for (const user of turn.users) {
      const lines = [`### 用户${user.time === undefined ? "" : ` · ${localDateTime(new Date(user.time))}`}`];
      if (user.text) lines.push(user.text);
      if (user.files.length > 0) {
        lines.push("**收到文件**", ...fileLines(user.files));
      }
      blocks.push(lines.join("\n"));
    }
    const assistants = turn.assistantMessages;
    if (assistants.length > 0) {
      assistants.forEach((assistant, assistantIndex) => {
        const lines = [
          `### DSH${assistant.time === undefined ? "" : ` · ${localDateTime(new Date(assistant.time))}`}`,
          assistant.text,
        ];
        if (assistantIndex === assistants.length - 1 && turn.filesSent.length > 0) {
          lines.push("**发送文件**", ...fileLines(turn.filesSent));
        }
        blocks.push(lines.join("\n"));
      });
    } else if (turn.filesSent.length > 0) {
      blocks.push(
        ["### DSH", "**发送文件**", ...fileLines(turn.filesSent)].join("\n"),
      );
    }
  });

  return `${blocks.join("\n\n")}\n`;
}

/** Default filename for an export, for example `2026-12-15_21-57-53.md`. */
export function defaultHistoryFilename(date: Date = new Date()): string {
  return `${localFileTimestamp(date)}.md`;
}

/**
 * Validate one user-supplied filename and force a Markdown extension. A
 * default timestamp name is used when the argument is absent or blank.
 */
export function normalizeHistoryFilename(
  input: string | undefined,
  date: Date = new Date(),
): string {
  let name = input?.trim() ?? "";
  if (!name) return defaultHistoryFilename(date);
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(name)) {
    throw new Error("文件名不能包含路径分隔符或 < > : \" | ? * 等字符");
  }
  if (name === "." || name === ".." || name.endsWith(".")) {
    throw new Error("文件名不合法");
  }
  if (!/\.md$/i.test(name)) name += ".md";
  if (name.length > 120) {
    throw new Error("文件名过长（最多 120 个字符）");
  }
  return name;
}
