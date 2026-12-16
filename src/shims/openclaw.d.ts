/**
 * Structural types for the few OpenClaw plugin-SDK modules referenced by the
 * vendored WeChat transport. They intentionally remain loose: the DSH bridge
 * owns the real behavior and only needs the upstream TypeScript to compile.
 */
declare module "openclaw/plugin-sdk/core" {
  export type OpenClawConfig = any;
  export type PluginRuntime = any;
  export type ChannelPlugin<T = any> = any;
  export function stripChannelTargetPrefix(target: string): string;
}

declare module "openclaw/plugin-sdk/channel-contract" {
  export type ChannelAccountSnapshot = any;
}

declare module "openclaw/plugin-sdk/reply-runtime" {
  export type ReplyPayload = { text?: string; mediaUrl?: string; mediaUrls?: string[] };
}

declare module "openclaw/plugin-sdk/temp-path" {
  export function resolvePreferredOpenClawTmpDir(): string;
}

declare module "openclaw/plugin-sdk/account-id" {
  export function normalizeAccountId(raw: string): string;
}

declare module "openclaw/plugin-sdk/config-mutation" {
  export function mutateConfigFile(params: unknown): Promise<void>;
}

declare module "openclaw/plugin-sdk/hook-runtime" {
  export function fireAndForgetHook(promise: Promise<unknown>, message: string): void;
  export function buildCanonicalSentMessageHookContext<T>(params: T): T;
  export function toPluginMessageContext<T>(context: T): T;
  export function toPluginMessageSentEvent<T>(context: T): T;
}

declare module "openclaw/plugin-sdk/plugin-runtime" {
  export function getGlobalHookRunner(): undefined;
}

declare module "openclaw/plugin-sdk/channel-outbound" {
  export function createTypingCallbacks(config: any): any;
  export const sendDurableMessageBatch: unknown;
}

declare module "qrcode-terminal" {
  const qrterm: {
    generate(text: string, options?: { small?: boolean }): void;
  };
  export default qrterm;
}

declare module "qrcode" {
  const QRCode: {
    toString(text: string, options?: Record<string, unknown>): Promise<string>;
    toBuffer(text: string, options?: Record<string, unknown>): Promise<Buffer>;
  };
  export default QRCode;
}
