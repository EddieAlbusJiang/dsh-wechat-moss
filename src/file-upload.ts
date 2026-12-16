import fs from "node:fs/promises";
import path from "node:path";

import { getMimeFromFilename } from "./vendor/openclaw-weixin/src/media/mime.js";

/**
 * DSH tool that uploads a local file to the WeChat conversation that owns the
 * calling Agent. The tool is registered only on WeChat Agent scopes; the
 * handler owns path checks and the actual delivery.
 */
export type UploadedFileKind = "image" | "video" | "file";

export interface FileUploadResult {
  ok: boolean;
  path: string;
  name: string;
  bytes: number;
  kind: UploadedFileKind;
  message: string;
}

export interface FileUploadHandler {
  sendFile(
    args: { path: string; text?: string },
    exec: { agent?: unknown },
  ): Promise<FileUploadResult>;
}

export interface UploadValidationResult {
  path: string;
  name: string;
  bytes: number;
  kind: UploadedFileKind;
  mime: string;
}

function comparablePath(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(comparablePath(root), comparablePath(target));
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

/**
 * Resolve one requested upload path and enforce the upload-directory and size
 * boundaries. Symlinks are resolved before the containment check, so a link
 * inside the workspace cannot expose a file outside the allowed roots.
 */
export async function validateUploadFile(options: {
  inputPath: string;
  baseDir: string;
  additionalRoots?: readonly string[];
  maxBytes: number;
}): Promise<UploadValidationResult> {
  const inputPath = options.inputPath.trim();
  if (!inputPath) throw new Error("weixin_send_file requires a non-empty path");
  const baseDir = path.resolve(options.baseDir);
  const target = path.resolve(baseDir, inputPath);

  let realTarget: string;
  try {
    realTarget = await fs.realpath(target);
  } catch (error) {
    throw new Error(
      `cannot read file "${inputPath}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const stats = await fs.stat(realTarget);
  if (!stats.isFile()) {
    throw new Error(`"${inputPath}" is not a regular file`);
  }
  if (stats.size > options.maxBytes) {
    throw new Error(
      `file "${inputPath}" is ${stats.size} bytes, above the ${options.maxBytes}-byte upload limit`,
    );
  }

  const roots = [baseDir, ...(options.additionalRoots ?? []).map((root) => path.resolve(baseDir, root))];
  const canonicalRoots: string[] = [];
  for (const root of roots) {
    try {
      canonicalRoots.push(await fs.realpath(root));
    } catch {
      // A configured extra root that does not exist cannot contain a file.
    }
  }
  if (!canonicalRoots.some((root) => isInside(root, realTarget))) {
    throw new Error(
      `file "${inputPath}" is outside the allowed upload directories (${canonicalRoots.join(", ")})`,
    );
  }

  const mime = getMimeFromFilename(realTarget);
  return {
    path: realTarget,
    name: path.basename(realTarget),
    bytes: stats.size,
    kind: mime.startsWith("image/")
      ? "image"
      : mime.startsWith("video/")
        ? "video"
        : "file",
    mime,
  };
}

/**
 * Build the model-facing tool definition. It is a plain Host tool definition
 * so the bundle does not need a runtime import from DSH.
 */
export function createWeixinSendFileTool(handler: FileUploadHandler): Record<string, unknown> {
  return {
    name: "weixin_send_file",
    host: "independent",
    description:
      "Upload a local file to the current WeChat conversation. " +
      "Use when the user asks to receive a file, image, video, document, or other attachment. " +
      "The file must be under the bot working directory (or an allowed upload directory). " +
      "The upload happens immediately; only tell the user the file was sent after this tool succeeds.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Local file to upload. Absolute paths are used as-is; relative paths resolve against the bot working directory.",
        },
        caption: {
          type: "string",
          description: "Optional text to send together with the file.",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          path: { type: "string" },
          name: { type: "string" },
          bytes: { type: "number" },
          kind: { type: "string", enum: ["image", "video", "file"] },
          message: { type: "string" },
        },
        required: ["ok", "path", "name", "bytes", "kind", "message"],
      },
      render(_args: unknown, value: FileUploadResult) {
        return [{ type: "text", text: value.message }];
      },
    },
    async execute(args: any, exec: { agent?: unknown }) {
      const inputPath = typeof args?.path === "string" ? args.path.trim() : "";
      if (!inputPath) throw new Error("weixin_send_file requires a non-empty path");
      const caption =
        typeof args?.caption === "string" && args.caption.trim()
          ? args.caption.trim()
          : undefined;
      return handler.sendFile(
        { path: inputPath, ...(caption ? { text: caption } : {}) },
        exec,
      );
    },
  };
}
