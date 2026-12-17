import path from "node:path";

import { INIT_PROMPT_FILENAME } from "./init-prompt.js";
import { POWER_ACTIONS, type PowerAction } from "./power-management.js";

/** Model route dedicated to WeChat turns, independent of DSH's global default. */
export interface BotModelConfig {
  provider: string;
  model: string;
}

/**
 * Public configuration of the bundle. All fields are optional so the row can
 * be overridden from a DSH profile patch without restating every default.
 */
export interface WeixinPluginConfig {
  /** Agent preset used for new WeChat sessions; omitted uses DSH's default. */
  agentPreset?: string;
  /** Directory WeChat sessions run in; omitted uses DSH's default workspace. */
  workingDirectory?: string;
  /** Permission preset applied to WeChat sessions. */
  permissionPreset?: string;
  /** Approval policy applied to WeChat sessions. */
  approvalPolicy?: "ask" | "never";
  /** Tool names denied to WeChat sessions. */
  toolsDeny?: string[];
  /**
   * Opt WeChat sessions into Agent Teams: the bot's Agent becomes a Team root
   * and may delegate to subagents through the `subagent` tools and the shared
   * task board. Defaults to false.
   */
  agentTeam?: boolean;
  /** Send a short failure notice to WeChat when processing fails. */
  errorNotices?: boolean;
  /** Ask DSH to stream progress messages while tools run. */
  replyProgressMessages?: boolean;
  /**
   * Model used for WeChat turns. When set, every WeChat turn selects this
   * route, independent of DSH's global default model in Settings.
   */
  botModel?: BotModelConfig;
  /**
   * Use the DSH default model selected in this instance for every WeChat turn.
   * Disable to keep a WeChat session on the model it was created with.
   */
  followDefaultModel?: boolean;
  /**
   * Reasoning effort requested for WeChat turns. Defaults to "low". The bridge
   * applies it only when the selected model advertises it; otherwise the model
   * default is used. Set to null to leave the effort unset.
   */
  reasoningEffort?: string | null;
  /**
   * Additional directories, besides the bot working directory, from which the
   * WeChat agent may upload local files. Relative entries resolve against the
   * bot working directory.
   */
  fileUploadRoots?: string[];
  /** Maximum size of one uploaded local file in bytes. */
  fileUploadMaxBytes?: number;
  /**
   * Create/reuse a DSH Workspace for the bot working directory and attach
   * matching WeChat sessions to it. Defaults to true.
   */
  organizeWorkspace?: boolean;
  /**
   * Display title used when creating the bot Workspace. Omitted uses the
   * working directory's final path segment.
   */
  workspaceTitle?: string;
  /**
   * Audit directory owned by the plugin. Exported conversation history is
   * mirrored to `<auditDirectory>/dialogHistory`. Relative paths resolve
   * against the bot working directory. The model should not be able to write
   * there; the plugin warns when the directory is inside the workspace or the
   * permission settings allow broader writes.
   */
  auditDirectory?: string;
  /**
   * Power actions the WeChat agent may request. Empty or omitted disables the
   * power_management tool. Supported values: shutdown, reboot, hibernate.
   */
  powerManagement?: string[];
  /** How long a QR login waits for the phone before expiring. */
  loginTimeoutMs?: number;
  /**
   * Markdown file whose content is sent as the first message of `/init` to
   * warm up the new conversation. Relative paths resolve against the plugin
   * package root. Defaults to `initPrompt.md`; set to null or an empty string
   * to disable the warm-up.
   */
  initPromptFile?: string | null;
}

export interface ResolvedWeixinConfig {
  agentPreset?: string;
  workingDirectory?: string;
  permissionPreset: string;
  approvalPolicy: "ask" | "never";
  toolsDeny: string[];
  agentTeam: boolean;
  errorNotices: boolean;
  replyProgressMessages: boolean;
  botModel?: BotModelConfig;
  followDefaultModel: boolean;
  reasoningEffort: string | null;
  fileUploadRoots: string[];
  fileUploadMaxBytes: number;
  organizeWorkspace: boolean;
  workspaceTitle?: string;
  auditDirectory?: string;
  powerManagement: PowerAction[];
  loginTimeoutMs: number;
  initPromptFile: string | null;
}

export const DEFAULT_TOOLS_DENY = ["ask_user_question", "plugin_manager"];

function parseBotModel(value: unknown): BotModelConfig | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(
      'dsh-wechat-moss: config.botModel must be an object like { provider: "deepseek", model: "deepseek-flash" }',
    );
  }
  const input = value as Record<string, unknown>;
  const provider =
    typeof input.provider === "string" ? input.provider.trim() : "";
  const model = typeof input.model === "string" ? input.model.trim() : "";
  if (!provider || !model) {
    throw new Error(
      'dsh-wechat-moss: config.botModel requires non-empty "provider" and "model"',
    );
  }
  return {
    provider,
    model,
  };
}

function parseReasoningEffort(value: unknown): string | null {
  if (value === null) return null;
  if (value === undefined) return "low";
  if (typeof value === "string") return value.trim() || "low";
  throw new Error(
    "dsh-wechat-moss: config.reasoningEffort must be a non-empty string or null",
  );
}

function parsePowerManagement(value: unknown): PowerAction[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error(
      'dsh-wechat-moss: config.powerManagement must be an array like ["shutdown", "reboot"]',
    );
  }
  const allowed = new Set<string>(POWER_ACTIONS);
  const actions: PowerAction[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new Error(
        `dsh-wechat-moss: config.powerManagement entries must be strings from ${POWER_ACTIONS.join(", ")}`,
      );
    }
    const action = item.trim().toLowerCase();
    if (!allowed.has(action)) {
      throw new Error(
        `dsh-wechat-moss: unsupported powerManagement action "${item}"; use ${POWER_ACTIONS.join(", ")}`,
      );
    }
    if (!actions.includes(action as PowerAction)) {
      actions.push(action as PowerAction);
    }
  }
  return actions;
}

function parseInitPromptFile(value: unknown): string | null {
  if (value === undefined) return INIT_PROMPT_FILENAME;
  if (value === null) return null;
  if (typeof value === "string") return value.trim() || null;
  throw new Error(
    "dsh-wechat-moss: config.initPromptFile must be a file path or null",
  );
}

export function resolveConfig(raw: unknown): ResolvedWeixinConfig {
  const input = (raw ?? {}) as Record<string, unknown>;
  const string = (key: string): string | undefined => {
    const value = input[key];
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  };
  const bool = (key: string, fallback: boolean): boolean =>
    typeof input[key] === "boolean" ? (input[key] as boolean) : fallback;

  const toolsDeny = Array.isArray(input.toolsDeny)
    ? input.toolsDeny.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : DEFAULT_TOOLS_DENY;
  const botModel = parseBotModel(input.botModel);
  const fileUploadRoots = Array.isArray(input.fileUploadRoots)
    ? input.fileUploadRoots
        .filter((item): item is string => typeof item === "string" && item.trim() !== "")
        .map((item) => item.trim())
    : [];

  return {
    ...(string("agentPreset") ? { agentPreset: string("agentPreset") } : {}),
    ...(string("workingDirectory") ? { workingDirectory: string("workingDirectory") } : {}),
    permissionPreset: string("permissionPreset") ?? "workspace-write",
    approvalPolicy: input.approvalPolicy === "ask" ? "ask" : "never",
    toolsDeny,
    agentTeam: bool("agentTeam", false),
    errorNotices: bool("errorNotices", true),
    replyProgressMessages: bool("replyProgressMessages", true),
    ...(botModel ? { botModel } : {}),
    followDefaultModel: bool("followDefaultModel", true),
    reasoningEffort: parseReasoningEffort(input.reasoningEffort),
    fileUploadRoots,
    fileUploadMaxBytes:
      typeof input.fileUploadMaxBytes === "number" &&
      Number.isFinite(input.fileUploadMaxBytes) &&
      input.fileUploadMaxBytes > 0
        ? Math.floor(input.fileUploadMaxBytes)
        : 100 * 1024 * 1024,
    organizeWorkspace: bool("organizeWorkspace", true),
    ...(string("workspaceTitle") ? { workspaceTitle: string("workspaceTitle") } : {}),
    ...(string("auditDirectory") ? { auditDirectory: string("auditDirectory") } : {}),
    powerManagement: parsePowerManagement(input.powerManagement),
    loginTimeoutMs:
      typeof input.loginTimeoutMs === "number" && Number.isFinite(input.loginTimeoutMs)
        ? Math.max(1000, input.loginTimeoutMs)
        : 8 * 60 * 1000,
    initPromptFile: parseInitPromptFile(input.initPromptFile),
  };
}

/**
 * Build the small OpenClaw-config-shaped object the vendored message pipeline
 * reads. It is not written to disk; credentials and sync state are owned by
 * the vendored account store.
 */
export function buildTransportConfig(
  config: ResolvedWeixinConfig,
  accountIds: readonly string[],
  stateDir: string,
): Record<string, unknown> {
  return {
    channels: {
      "openclaw-weixin": {
        errorNotices: config.errorNotices,
        replyProgressMessages: config.replyProgressMessages,
        quoteCache: { enabled: true },
        accounts: Object.fromEntries(accountIds.map((id) => [id, { enabled: true }])),
      },
    },
    messages: {
      inbound: {
        // The bridge processes one message at a time. Letting the transport
        // merge bursts would delay every text behind the image window.
        byChannel: { "openclaw-weixin": 0 },
      },
    },
    session: {
      store: path.join(stateDir, "sessions"),
    },
  };
}
