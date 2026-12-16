import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

import type { BridgeLogger } from "./log.js";

export const POWER_ACTIONS = ["shutdown", "reboot", "hibernate", "lock"] as const;
export type PowerAction = (typeof POWER_ACTIONS)[number];

export const POWER_CONFIRMATION_TTL_MS = 5 * 60 * 1000;
export const POWER_MAX_DELAY_SECONDS = 315_360_000;

const ACTION_LABELS: Record<PowerAction, string> = {
  shutdown: "关机",
  reboot: "重启",
  hibernate: "休眠",
  lock: "锁屏",
};

export interface PowerPlan {
  action: PowerAction;
  /** Effective delay passed to Windows. Hibernate is always immediate. */
  delaySeconds: number;
  requestedDelaySeconds: number;
  ignoredDelay: boolean;
  prompt: string;
}

export interface PendingPowerAction extends PowerPlan {
  id: string;
  sessionId: string;
  createdAt: number;
  expiresAt: number;
}

export interface PowerExecutionResult {
  ok: boolean;
  message: string;
}

export type PowerExecutor = (
  pending: PendingPowerAction,
) => Promise<PowerExecutionResult> | PowerExecutionResult;

export type PowerConsumeResult =
  | { status: "none" }
  | { status: "handled"; message: string }
  | { status: "notice"; message: string };

export interface PowerToolResult {
  ok: true;
  status: "confirmation_required";
  action: PowerAction;
  delaySeconds: number;
  message: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseDelaySeconds(value: unknown): number {
  if (value === undefined || value === null || value === "") return 0;
  let numeric: number;
  if (typeof value === "number") {
    numeric = value;
  } else if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    numeric = Number(value.trim());
  } else {
    numeric = Number.NaN;
  }
  if (
    !Number.isInteger(numeric) ||
    numeric < 0 ||
    numeric > POWER_MAX_DELAY_SECONDS
  ) {
    throw new Error(
      `power_management delaySeconds must be an integer between 0 and ${POWER_MAX_DELAY_SECONDS}`,
    );
  }
  return numeric;
}

/** Validate one request and build the code-generated confirmation prompt. */
export function planPowerAction(
  allowedActions: readonly PowerAction[],
  actionInput: unknown,
  delayInput?: unknown,
): PowerPlan {
  if (typeof actionInput !== "string") {
    throw new Error(
      `power_management action must be one of ${POWER_ACTIONS.join(", ")}`,
    );
  }
  const action = actionInput.trim().toLowerCase() as PowerAction;
  if (!POWER_ACTIONS.includes(action)) {
    throw new Error(
      `unsupported power_management action "${actionInput}"; use ${POWER_ACTIONS.join(", ")}`,
    );
  }
  if (!allowedActions.includes(action)) {
    throw new Error(
      `power action "${action}" is not allowed by powerManagement` +
        (allowedActions.length > 0
          ? ` (allowed: ${allowedActions.join(", ")})`
          : " (power management is disabled)"),
    );
  }
  const requestedDelaySeconds = parseDelaySeconds(delayInput);
  // Hibernate and lock are always immediate; a requested delay is ignored.
  const alwaysImmediate = action === "hibernate" || action === "lock";
  const ignoredDelay = alwaysImmediate && requestedDelaySeconds > 0;
  const delaySeconds = alwaysImmediate ? 0 : requestedDelaySeconds;
  const label = ACTION_LABELS[action];
  const timing =
    delaySeconds > 0
      ? `确认后 ${delaySeconds} 秒执行`
      : "确认后立即执行";
  const ttlMinutes = Math.max(1, Math.round(POWER_CONFIRMATION_TTL_MS / 60_000));
  const lines = [
    "【电源操作确认】",
    `操作：${label}（${timing}）`,
  ];
  if (action === "shutdown" || action === "reboot") {
    lines.push("注意：关机/重启会关闭正在运行的程序，未保存的工作可能丢失。");
  }
  if (ignoredDelay) {
    lines.push(`注意：${label}不支持延时，将立即执行。`);
  }
  lines.push(
    "请回复“确认”或“yes”执行；回复“取消”或“no”取消。",
    `本确认 ${ttlMinutes} 分钟内有效；回复其他内容将取消本次请求。`,
  );
  return {
    action,
    delaySeconds,
    requestedDelaySeconds,
    ignoredDelay,
    prompt: lines.join("\n"),
  };
}

/** Match only the documented confirmation and cancellation replies. */
export function normalizePowerReply(
  text: string,
): "confirm" | "cancel" | "other" {
  let normalized = String(text ?? "").trim().toLowerCase();
  normalized = normalized.replace(/^[“”"'‘’]+|[“”"'‘’]+$/g, "").trim();
  normalized = normalized.replace(/[\s。.!！?？]+$/u, "").trim();
  if (normalized === "yes" || normalized === "确认") return "confirm";
  if (normalized === "no" || normalized === "取消") return "cancel";
  return "other";
}

export interface PowerConfirmationManagerOptions {
  executor: PowerExecutor;
  ttlMs?: number;
  now?: () => number;
  log?: Pick<BridgeLogger, "info" | "warn" | "error">;
}

/**
 * Keeps one pending power confirmation per WeChat Session. The tool only
 * registers a request; only a later inbound user message handled here can
 * confirm it. Pending requests are intentionally memory-only and disappear on
 * reload.
 */
export class PowerConfirmationManager {
  private readonly pending = new Map<string, PendingPowerAction>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly log?: Pick<BridgeLogger, "info" | "warn" | "error">;

  constructor(private readonly options: PowerConfirmationManagerOptions) {
    this.ttlMs = options.ttlMs ?? POWER_CONFIRMATION_TTL_MS;
    this.now = options.now ?? Date.now;
    this.log = options.log;
  }

  request(sessionId: string, plan: PowerPlan): PendingPowerAction {
    const timestamp = this.now();
    const pending: PendingPowerAction = {
      id: randomUUID(),
      sessionId,
      ...plan,
      createdAt: timestamp,
      expiresAt: timestamp + this.ttlMs,
    };
    this.pending.set(sessionId, pending);
    this.log?.info(
      `power confirmation requested: action=${pending.action} delay=${pending.delaySeconds}s session=${sessionId}`,
    );
    return pending;
  }

  get(sessionId: string): PendingPowerAction | undefined {
    return this.pending.get(sessionId);
  }

  cancel(sessionId: string): boolean {
    return this.pending.delete(sessionId);
  }

  clear(): void {
    this.pending.clear();
  }

  /**
   * Consume a user reply when a confirmation is pending. Confirmation runs the
   * executor at most once; expiry and unrelated messages never execute it.
   */
  async consume(sessionId: string, text: string): Promise<PowerConsumeResult> {
    const pending = this.pending.get(sessionId);
    if (!pending) return { status: "none" };
    const reply = normalizePowerReply(text);
    const timestamp = this.now();
    if (timestamp >= pending.expiresAt) {
      this.pending.delete(sessionId);
      this.log?.info(
        `power confirmation expired: action=${pending.action} session=${sessionId}`,
      );
      if (reply === "confirm" || reply === "cancel") {
        return {
          status: "handled",
          message: "先前的电源操作确认已过期，未执行。请重新发起请求。",
        };
      }
      return {
        status: "notice",
        message: "先前的电源操作确认已过期，已取消。",
      };
    }
    if (reply === "confirm") {
      this.pending.delete(sessionId);
      this.log?.info(
        `power action confirmed: action=${pending.action} delay=${pending.delaySeconds}s session=${sessionId}`,
      );
      try {
        const result = await this.options.executor(pending);
        return { status: "handled", message: result.message };
      } catch (error) {
        const detail = errorMessage(error);
        this.log?.error(
          `power action execution failed: action=${pending.action} session=${sessionId}: ${detail}`,
        );
        return {
          status: "handled",
          message: `电源操作执行失败：${detail}`,
        };
      }
    }
    this.pending.delete(sessionId);
    if (reply === "cancel") {
      this.log?.info(
        `power action cancelled: action=${pending.action} session=${sessionId}`,
      );
      return { status: "handled", message: "已取消电源操作。" };
    }
    this.log?.info(
      `power confirmation cancelled by another message: action=${pending.action} session=${sessionId}`,
    );
    return {
      status: "notice",
      message: "已取消待确认的电源操作。",
    };
  }
}

export function powerCommand(plan: Pick<PowerPlan, "action" | "delaySeconds">): {
  executable: string;
  args: string[];
} {
  switch (plan.action) {
    case "shutdown":
      return {
        executable: "shutdown.exe",
        args: ["/s", "/t", String(plan.delaySeconds)],
      };
    case "reboot":
      return {
        executable: "shutdown.exe",
        args: ["/r", "/t", String(plan.delaySeconds)],
      };
    case "hibernate":
      return { executable: "shutdown.exe", args: ["/h"] };
    case "lock":
      return {
        executable: "rundll32.exe",
        args: ["user32.dll,LockWorkStation"],
      };
  }
}

export function powerAckMessage(
  plan: Pick<PowerPlan, "action" | "delaySeconds">,
): string {
  const label = ACTION_LABELS[plan.action];
  if (plan.delaySeconds > 0) {
    return `已确认执行：将在 ${plan.delaySeconds} 秒后${label}。`;
  }
  return `已确认执行：正在${label}。`;
}

export interface WindowsPowerExecutorOptions {
  spawnFn?: typeof spawn;
  platform?: NodeJS.Platform;
  /**
   * Grace period before spawning so the confirmation acknowledgement can reach
   * WeChat before the machine starts shutting down. Defaults to 300 ms.
   */
  graceMs?: number;
}

/** Spawn the fixed Windows power command; tests inject a fake spawn. */
export function createWindowsPowerExecutor(
  options: WindowsPowerExecutorOptions = {},
): PowerExecutor {
  const spawnFn = options.spawnFn ?? spawn;
  const platform = options.platform ?? process.platform;
  const graceMs = Math.max(0, options.graceMs ?? 300);
  return async (pending) => {
    if (platform !== "win32") {
      throw new Error("power management is only supported on Windows");
    }
    const { executable, args } = powerCommand(pending);
    const spawnChild = (): Promise<void> => new Promise<void>((resolve, reject) => {
      let child;
      try {
        child = spawnFn(executable, args, {
          windowsHide: true,
          stdio: "ignore",
        });
      } catch (error) {
        reject(error);
        return;
      }
      let settled = false;
      child.once("spawn", () => {
        if (settled) return;
        settled = true;
        child.unref();
        resolve();
      });
      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      });
    });
    // Schedule the fixed command after the acknowledgement has a chance to be
    // delivered; the returned promise settles as soon as spawning succeeded.
    await new Promise<void>((resolve, reject) => {
      if (graceMs === 0) {
        void spawnChild().then(resolve, reject);
        return;
      }
      const timer = setTimeout(() => {
        void spawnChild().then(resolve, reject);
      }, graceMs);
      timer.unref?.();
    });
    return { ok: true, message: powerAckMessage(pending) };
  };
}

export interface PowerManagementToolOptions {
  allowedActions: readonly PowerAction[];
  requestConfirmation: (
    plan: PowerPlan,
    exec: { agent?: unknown },
  ) => Promise<PowerToolResult> | PowerToolResult;
}

/** Build the per-agent model-facing tool definition. */
export function createPowerManagementTool(
  options: PowerManagementToolOptions,
): Record<string, unknown> {
  const allowedActions = [...options.allowedActions];
  if (allowedActions.length === 0) {
    throw new Error("power_management requires at least one allowed action");
  }
  const actionList = allowedActions.join(", ");
  const delayNote = [
    allowedActions.includes("shutdown") || allowedActions.includes("reboot")
      ? "shutdown and reboot support delaySeconds through Windows shutdown.exe /t."
      : "",
    allowedActions.includes("hibernate")
      ? "Hibernate is always immediate and ignores delaySeconds."
      : "",
    allowedActions.includes("lock")
      ? "Lock locks the screen immediately and ignores delaySeconds."
      : "",
  ]
    .filter(Boolean)
    .join(" ");
  return {
    name: "power_management",
    host: "independent",
    description:
      `Manage this Windows computer's power state. Allowed actions: ${actionList}. ` +
      "Use only when the user explicitly asks to shut down, reboot, hibernate, or lock this computer. " +
      "This tool never executes immediately: it registers a request, the bridge sends a confirmation prompt to the user, " +
      "and the action runs only after the user replies \"确认\" or \"yes\". " +
      delayNote,
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: allowedActions,
          description: `Power action to request: ${actionList}.`,
        },
        delaySeconds: {
          type: "integer",
          minimum: 0,
          maximum: POWER_MAX_DELAY_SECONDS,
          description:
            "Delay in seconds for shutdown or reboot, passed to Windows shutdown.exe /t. " +
            "Omit or use 0 for immediate execution. Hibernate is always immediate and ignores this value.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          status: { type: "string", enum: ["confirmation_required"] },
          action: { type: "string", enum: allowedActions },
          delaySeconds: { type: "number" },
          message: { type: "string" },
        },
        required: ["ok", "status", "action", "delaySeconds", "message"],
      },
      render(_args: unknown, value: PowerToolResult) {
        return [{ type: "text", text: value.message }];
      },
    },
    async execute(args: any, exec: { agent?: unknown }) {
      const plan = planPowerAction(
        allowedActions,
        args?.action,
        args?.delaySeconds,
      );
      return await options.requestConfirmation(plan, exec);
    },
  };
}
