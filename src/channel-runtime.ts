import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { chunkText, sniffImageMediaType, type AgentBridge } from "./agent-bridge.js";
import type { BridgeLogger } from "./log.js";

type AnyContext = any;

export interface RuntimeOptions {
  ctx: AnyContext;
  log: BridgeLogger;
  bridge: AgentBridge;
  config: ResolvedTransportConfig;
  stateDir: string;
  accountId: string;
}

type ResolvedTransportConfig = {
  errorNotices: boolean;
  replyProgressMessages: boolean;
};

const IMAGE_EXTENSION: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

function safeRelativeDirectory(input: string | undefined): string {
  const segments = (input ?? "inbound")
    .split(/[\\/]+/)
    .filter((segment) => segment && segment !== "." && segment !== "..");
  return segments.length > 0 ? segments.join(path.sep) : "inbound";
}

function extensionFor(
  contentType: string | undefined,
  originalFilename: string | undefined,
  bytes: Uint8Array,
): string {
  const fromName = originalFilename ? path.extname(originalFilename) : "";
  if (/^\.[a-zA-Z0-9]{1,8}$/.test(fromName)) return fromName.toLowerCase();
  if (contentType && IMAGE_EXTENSION[contentType]) return IMAGE_EXTENSION[contentType];
  const sniffed = sniffImageMediaType(bytes);
  if (sniffed) return IMAGE_EXTENSION[sniffed] ?? ".bin";
  switch (contentType) {
    case "audio/wav":
      return ".wav";
    case "audio/silk":
      return ".silk";
    case "video/mp4":
      return ".mp4";
    case "application/pdf":
      return ".pdf";
    default:
      return ".bin";
  }
}

/**
 * Adapt the small slice of OpenClaw's ChannelRuntime the WeChat plugin needs.
 * The reply dispatcher is replaced by the DSH Agent bridge while the upstream
 * transport still owns authorization, media preparation, quotes, and delivery.
 */
export function createChannelRuntime(options: RuntimeOptions): AnyContext {
  const { log, bridge, config, stateDir, accountId } = options;

  return {
    commands: {
      shouldComputeCommandAuthorized(body: string): boolean {
        return body.trim().startsWith("/");
      },
    },
    media: {
      async saveMediaBuffer(
        buffer: Buffer,
        contentType?: string,
        subdir?: string,
        maxBytes?: number,
        originalFilename?: string,
      ): Promise<{ path: string }> {
        if (maxBytes !== undefined && buffer.length > maxBytes) {
          throw new Error(`media exceeds the ${maxBytes}-byte inbound limit`);
        }
        const directory = path.join(
          stateDir,
          "media",
          safeRelativeDirectory(subdir),
        );
        await fs.mkdir(directory, { recursive: true });
        const extension = extensionFor(contentType, originalFilename, buffer);
        const filePath = path.join(directory, `${randomUUID()}${extension}`);
        await fs.writeFile(filePath, buffer, { mode: 0o600 });
        return { path: filePath };
      },
    },
    routing: {
      resolveAgentRoute(input: { peer?: { id?: string } }) {
        const peerId = input.peer?.id ?? "unknown";
        const sessionKey = `weixin:${accountId}:${peerId}`;
        return {
          agentId: "weixin",
          sessionKey,
          mainSessionKey: sessionKey,
        };
      },
    },
    session: {
      resolveStorePath(): string {
        return path.join(stateDir, "sessions");
      },
      async recordInboundSession(): Promise<void> {
        // Session ownership belongs to DSH; the bridge persists its own Agent
        // sessions through the Host's Session store.
      },
    },
    reply: {
      finalizeInboundContext<T>(ctx: T): T {
        return ctx;
      },
      resolveHumanDelayConfig(): Record<string, never> {
        return {};
      },
      createReplyDispatcherWithTyping(args: {
        deliver(payload: { text?: string; mediaUrl?: string; mediaUrls?: string[] }, info: { kind: string }): Promise<void>;
        onError?(error: unknown, info: { kind: string }): void;
      }) {
        return {
          dispatcher: {
            deliver: args.deliver,
          },
          replyOptions: {},
          markDispatchIdle(): void {},
        };
      },
      async withReplyDispatcher<T>(args: { run: () => Promise<T> }): Promise<T> {
        return args.run();
      },
      async dispatchReplyFromConfig(args: {
        ctx: any;
        dispatcher: {
          deliver(
            payload: { text?: string; mediaUrl?: string; mediaUrls?: string[] },
            info: { kind: string },
          ): Promise<void>;
        };
      }): Promise<void> {
        const inbound = args.ctx;
        const userId = String(inbound.From || inbound.To || "");
        const text = await bridge.handleMessage(
          {
            accountId: String(inbound.AccountId || accountId),
            userId,
            text: String(inbound.Body ?? ""),
            replyToBody:
              typeof inbound.ReplyToBody === "string" ? inbound.ReplyToBody : undefined,
            mediaPath: typeof inbound.MediaPath === "string" ? inbound.MediaPath : undefined,
            mediaType: typeof inbound.MediaType === "string" ? inbound.MediaType : undefined,
            media: Array.isArray(inbound.media) ? inbound.media : undefined,
            mediaPaths: Array.isArray(inbound.MediaPaths) ? inbound.MediaPaths : undefined,
            mediaTypes: Array.isArray(inbound.MediaTypes) ? inbound.MediaTypes : undefined,
          },
          async (payload, info) => {
            await args.dispatcher.deliver(payload, info);
          },
        );
        const chunks = chunkText(text);
        if (chunks.length === 0) {
          // Multi-step Agent turns deliver their intermediate outputs directly
          // through the callback above; an empty return means there is no
          // additional final reply to send.
          log.debug?.("no additional reply text to deliver");
          return;
        }
        for (const chunk of chunks) {
          await args.dispatcher.deliver({ text: chunk }, { kind: "final" });
        }
        log.info(`delivered ${chunks.length} message part(s) to WeChat`);
      },
    },
  };
}
