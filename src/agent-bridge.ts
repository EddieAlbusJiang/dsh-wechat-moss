import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";

import {
  auditWarnings,
  prepareAuditDestination,
  type AuditDestination,
} from "./audit-directory.js";
import type { ResolvedWeixinConfig } from "./config.js";
import {
  commandReply,
  helpReply,
  parseBotCommand,
  unknownCommandReply,
} from "./commands.js";
import {
  createWeixinSendFileTool,
  validateUploadFile,
  type FileUploadResult,
} from "./file-upload.js";
import {
  collectHistoryTurns,
  normalizeHistoryFilename,
  renderHistoryMarkdown,
  type HistoryTurn,
} from "./history-export.js";
import { composeInitMessage, loadInitPrompt } from "./init-prompt.js";
import type { BridgeLogger } from "./log.js";
import {
  PowerConfirmationManager,
  createPowerManagementTool,
  createWindowsPowerExecutor,
  type PowerExecutor,
  type PowerPlan,
  type PowerToolResult,
} from "./power-management.js";
import { SessionStore, type PeerSession } from "./session-store.js";
import { weixinSessionTitle } from "./session-title.js";
import { WorkspaceOrganizer } from "./workspace-organizer.js";

type AnyContext = any;

type ImageMediaType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export interface InboundBridgeContext {
  accountId: string;
  userId: string;
  text: string;
  replyToBody?: string;
  mediaPath?: string;
  mediaType?: string;
  media?: Array<{ path?: string; contentType?: string; fileName?: string; messageId?: string }>;
  mediaPaths?: string[];
  mediaTypes?: string[];
}

export type SessionEvent = { type: string; seq: number; data: any };

export interface TurnOutcome {
  text: string;
  reason?: any;
}

/** Result of one Agent turn, including any intermediate step messages sent. */
export interface TurnExecution {
  events: SessionEvent[];
  /** Text of the last step, held for the normal final-reply path. */
  finalStepText?: string;
  /** Number of intermediate step messages delivered through the callback. */
  deliveredSteps: number;
}

interface PendingStepOutput {
  turn?: number;
  step?: number;
  text: string;
}

interface ExportedHistory {
  filePath: string;
  relativePath: string;
  turns: number;
  auditFilePath?: string;
  auditError?: string;
  auditWarnings: string[];
}

interface AuditState {
  destination: AuditDestination;
  warnings: string[];
}

export type DeliveryFn = (
  payload: { text?: string; mediaUrl?: string; mediaUrls?: string[] },
  info: { kind: string },
) => Promise<void>;

function newWeixinSessionId(): string {
  return `weixin-${randomUUID()}`;
}

function withAuditWarnings(message: string, warnings: readonly string[]): string {
  if (warnings.length === 0) return message;
  return `${message}\n\n${warnings.map((warning) => `警告：${warning}`).join("\n")}`;
}

/** Stable, path-safe, privacy-preserving DSH Session id for one WeChat peer. */
export function sessionIdFor(accountId: string, userId: string): string {
  const digest = createHash("sha256")
    .update(accountId)
    .update("\u0000")
    .update(userId)
    .digest("hex")
    .slice(0, 32);
  return `weixin-${digest}`;
}

/** Extract visible text from a DSH content-block array. */
export function contentText(content: readonly any[] | undefined): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

/**
 * Select the final assistant text and terminal turn reason from the events
 * committed after our prompt. Mirrors the stable part of DSH's
 * `AssistantOutputFold`: the last non-empty committed assistant message wins,
 * otherwise accumulated attempt text is used.
 */
export function collectTurnOutcome(events: readonly SessionEvent[]): TurnOutcome {
  let text = "";
  let reason: any;
  let streamFallback = "";
  for (const event of events) {
    if (event.type === "assistant/message") {
      const value = contentText(event.data?.message?.content);
      if (value.trim() !== "") {
        text = value;
        streamFallback = "";
      }
    } else if (event.type === "assistant/attempt") {
      for (const record of event.data?.stream ?? []) {
        if (record?.type === "text-chunks" && Array.isArray(record.texts)) {
          streamFallback += record.texts.join("");
        }
      }
    } else if (event.type === "turn/end") {
      reason = event.data?.reason;
    }
  }
  return { text: text || streamFallback, ...(reason === undefined ? {} : { reason }) };
}

/** Identify the raster formats DSH can admit as image attachments. */
export function sniffImageMediaType(bytes: Uint8Array): ImageMediaType | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return undefined;
}

/** Split a long reply at a natural boundary so WeChat receives complete messages. */
export function chunkText(input: string, limit = 3500): string[] {
  if (input.length <= limit) return input.trim() ? [input] : [];
  const chunks: string[] = [];
  let rest = input;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const newline = window.lastIndexOf("\n");
    const space = window.lastIndexOf(" ");
    let cut = Math.max(newline, space);
    if (cut < Math.floor(limit * 0.5)) cut = limit;
    const piece = rest.slice(0, cut).trimEnd();
    if (piece.trim()) chunks.push(piece);
    rest = rest.slice(cut).trimStart();
  }
  if (rest.trim()) chunks.push(rest);
  return chunks;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) {
    if (child !== null && typeof child === "object" && !Object.isFrozen(child)) {
      deepFreeze(child);
    }
  }
  return value;
}

function makeUserMessage(content: readonly any[], sourceKind = "user"): any {
  return deepFreeze({
    id: randomUUID(),
    role: "user",
    content,
    source: { kind: sourceKind },
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isSessionNotFound(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: string }).code === "SESSION_QUERY_SESSION_NOT_FOUND",
  );
}

/**
 * Drives one persistent DSH Agent per WeChat peer. The bridge owns all live
 * Agent handles it creates and disposes them when the DSH plugin unloads.
 */
export class AgentBridge {
  private readonly handles = new Map<string, { dispose(): Promise<void> }>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly deliveries = new Map<string, DeliveryFn>();
  private readonly sessions: SessionStore;
  private readonly workspaces: WorkspaceOrganizer;
  private readonly powerConfirmations: PowerConfirmationManager;
  private auditPromise?: Promise<AuditState | undefined>;
  private disposed = false;

  constructor(
    private readonly ctx: AnyContext,
    private readonly config: ResolvedWeixinConfig,
    private readonly log: BridgeLogger,
    stateDir?: string,
    options: { powerExecutor?: PowerExecutor } = {},
  ) {
    this.sessions = new SessionStore(
      stateDir ? path.join(stateDir, "bridge", "sessions.json") : undefined,
    );
    this.workspaces = new WorkspaceOrganizer({
      ctx,
      resolveWorkingDirectory: () => this.ensureWorkingDirectory(),
      ...(config.workspaceTitle ? { title: config.workspaceTitle } : {}),
      ...(stateDir
        ? { stateFile: path.join(stateDir, "bridge", "workspace-migrations.json") }
        : {}),
      log,
      enabled: config.organizeWorkspace,
    });
    this.powerConfirmations = new PowerConfirmationManager({
      executor: options.powerExecutor ?? createWindowsPowerExecutor(),
      log,
    });
  }

  async handleMessage(
    input: InboundBridgeContext,
    delivery?: DeliveryFn,
  ): Promise<string> {
    if (this.disposed) throw new Error("the WeChat bridge is shutting down");
    if (!input.userId.trim()) throw new Error("a WeChat sender id is required");
    const key = `${input.accountId}:${input.userId}`;
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.processMessage(input, delivery));
    this.queues.set(key, next);
    try {
      return await next;
    } finally {
      if (this.queues.get(key) === next) this.queues.delete(key);
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.powerConfirmations.clear();
    const handles = [...this.handles.values()];
    this.handles.clear();
    await Promise.allSettled(handles.map((handle) => handle.dispose()));
  }

  /**
   * One-time migration of existing WeChat sessions into DSH Workspaces.
   * Safe to call repeatedly; the migration marker makes it idempotent.
   */
  async organizeWorkspaces(): Promise<void> {
    await this.workspaces.organizeExisting();
  }

  /**
   * Resolve and materialize the configured audit directory once. Startup calls
   * this so warnings about model-writable audit locations are visible even
   * before the first export; export retries if startup preparation failed.
   */
  async prepareAuditDirectory(): Promise<void> {
    await this.auditState();
  }

  private async auditState(): Promise<AuditState | undefined> {
    if (!this.config.auditDirectory) return undefined;
    if (!this.auditPromise) {
      this.auditPromise = this.buildAuditState().catch((error) => {
        this.auditPromise = undefined;
        throw error;
      });
    }
    return this.auditPromise;
  }

  private async buildAuditState(): Promise<AuditState> {
    const configured = this.config.auditDirectory;
    if (!configured) throw new Error("auditDirectory is not configured");
    const workspace = await this.ensureWorkingDirectory();
    const destination = await prepareAuditDestination(configured, workspace);
    const warnings = auditWarnings(destination, {
      permissionPreset: this.config.permissionPreset,
      approvalPolicy: this.config.approvalPolicy,
    });
    this.log.info(
      `audit directory: ${destination.root}; dialog history: ${destination.dialogHistory}`,
    );
    for (const warning of warnings) this.log.warn(warning);
    return { destination, warnings };
  }

  private async processMessage(
    input: InboundBridgeContext,
    delivery?: DeliveryFn,
  ): Promise<string> {
    let record = await this.sessions.ensurePeer(
      input.accountId,
      input.userId,
      sessionIdFor(input.accountId, input.userId),
    );
    let workingInput = input;
    let powerNotice: string | undefined;
    const powerReply = await this.powerConfirmations.consume(
      record.sessionId,
      input.text,
    );
    // Power confirmation prompts and results are bridge-generated, so they use
    // the same marker as command replies.
    if (powerReply.status === "handled") return commandReply(powerReply.message);
    if (powerReply.status === "notice") {
      powerNotice = commandReply(powerReply.message);
    }
    const respond = (text: string): string =>
      powerNotice ? `${powerNotice}\n\n${text}` : text;

    const command = parseBotCommand(input.text);
    if (command) {
      switch (command.kind) {
        case "export":
          return respond(
            commandReply(
              await this.handleExportCommand(input, record, command.filename),
            ),
          );
        case "clear": {
          record = await this.resetConversation(
            input.accountId,
            input.userId,
            record.sessionId,
          );
          await this.prepareEmptyConversation(record);
          return respond(commandReply("已开启新对话，旧对话记录仍保留在 DSH 会话中。"));
        }
        case "help":
          return respond(commandReply(helpReply()));
        case "init": {
          record = await this.resetConversation(
            input.accountId,
            input.userId,
            record.sessionId,
          );
          const initPrompt = await loadInitPrompt(this.config.initPromptFile, this.log);
          const text = composeInitMessage(initPrompt, command.instruction);
          if (!text) {
            await this.prepareEmptyConversation(record);
            return respond(commandReply("已开启新对话，旧对话记录仍保留在 DSH 会话中。"));
          }
          workingInput = { ...input, text };
          break;
        }
        case "compact":
          return respond(
            commandReply(
              await this.handleCompactCommand(input, record, command.instruction),
            ),
          );
      }
    } else if (input.text.trim().startsWith("/")) {
      // Every slash message is a command; unknown ones are answered here so
      // they never reach the model.
      return respond(commandReply(unknownCommandReply(input.text)));
    }

    const agent = await this.ensureAgent(record.sessionId, record.summary);
    this.applyExecutionConstraints(agent);
    await this.applyWorkingDirectory(agent);
    await this.applyModelSelection(agent);
    const content = await this.buildContentForModel(
      workingInput,
      await this.modelSupportsImages(agent),
    );
    if (content.length === 0) throw new Error("the WeChat message has no content");

    let turn: TurnExecution;
    try {
      turn = await this.executeAgentTurn(agent, content, delivery);
    } catch (error) {
      // A failed step delivery ends this turn; do not leave a stale power
      // confirmation behind for the next message.
      this.powerConfirmations.cancel(record.sessionId);
      throw error;
    }
    const outcome = collectTurnOutcome(turn.events);
    const pendingPower = this.powerConfirmations.get(record.sessionId);
    if (pendingPower) {
      const kind = outcome.reason?.kind;
      if (
        kind === "error" ||
        kind === "aborted" ||
        kind === "interrupted" ||
        kind === "blocked"
      ) {
        this.powerConfirmations.cancel(record.sessionId);
      } else {
        this.log.info(
          `sending power confirmation prompt: action=${pendingPower.action} delay=${pendingPower.delaySeconds}s session=${record.sessionId}`,
        );
        return respond(commandReply(pendingPower.prompt));
      }
    }
    return respond(this.finalAnswerForTurn(turn, outcome));
  }

  private requestPowerConfirmation(
    plan: PowerPlan,
    exec: { agent?: any },
  ): PowerToolResult {
    const sessionId = exec?.agent?.session?.id;
    if (typeof sessionId !== "string" || !sessionId.startsWith("weixin-")) {
      throw new Error("power_management requires an active WeChat session");
    }
    if (!this.deliveries.has(sessionId)) {
      throw new Error(
        "power_management can only be used while handling a WeChat message",
      );
    }
    const pending = this.powerConfirmations.request(sessionId, plan);
    return {
      ok: true,
      status: "confirmation_required",
      action: pending.action,
      delaySeconds: pending.delaySeconds,
      message:
        "Confirmation prompt will be sent to the WeChat user. " +
        "Do not claim the power action has run; wait for the user's confirmation." +
        (plan.ignoredDelay
          ? " Hibernate is always immediate; the requested delay was ignored."
          : ""),
    };
  }

  private async executeAgentTurn(
    agent: any,
    content: readonly any[],
    delivery?: DeliveryFn,
    sourceKind = "user",
  ): Promise<TurnExecution> {
    const firstSeq = Number(agent.session.seq);
    const sessionId = String(agent.session.id);
    const events: SessionEvent[] = [];
    let activeStep: { turn?: number; step?: number } | undefined;
    let pendingStep: PendingStepOutput | undefined;
    let deliveredSteps = 0;
    let deliveryQueue: Promise<void> = Promise.resolve();
    let deliveryError: unknown;

    const flushPendingStep = (): void => {
      if (!pendingStep || !delivery) return;
      const current = pendingStep;
      pendingStep = undefined;
      const chunks = chunkText(current.text);
      if (chunks.length === 0) return;
      deliveredSteps += 1;
      const label = `session=${sessionId} turn=${current.turn ?? "?"} step=${current.step ?? "?"}`;
      deliveryQueue = deliveryQueue
        .then(async () => {
          for (const chunk of chunks) {
            await delivery({ text: chunk }, { kind: "step" });
          }
          this.log.info(
            `delivered step output ${label} (${chunks.length} part(s), ${current.text.length} chars)`,
          );
        })
        .catch((error) => {
          if (deliveryError === undefined) deliveryError = error;
          this.log.error(
            `failed to deliver step output ${label}: ${errorMessage(error)}`,
          );
        });
    };

    const stop = this.ctx.on(
      "session/event",
      (session: any, event: SessionEvent) => {
        if (session !== agent.session || Number(event.seq) < firstSeq) return;
        events.push(event);
        if (!delivery) return;
        if (event.type === "turn/start" || event.type === "step/start") {
          // A new step (or turn) proves the previous step is not the final
          // one, so its text can be sent immediately.
          flushPendingStep();
          activeStep =
            event.type === "step/start"
              ? { turn: event.data?.turn, step: event.data?.step }
              : undefined;
        } else if (event.type === "assistant/message") {
          if (!activeStep) return;
          const text = contentText(event.data?.message?.content);
          if (!text.trim()) return;
          pendingStep = {
            ...(activeStep.turn === undefined ? {} : { turn: activeStep.turn }),
            ...(activeStep.step === undefined ? {} : { step: activeStep.step }),
            text,
          };
        } else if (event.type === "turn/end") {
          activeStep = undefined;
        }
      },
    );
    if (delivery) this.deliveries.set(sessionId, delivery);
    try {
      agent.followup(makeUserMessage(content, sourceKind));
      await this.waitForIdle(agent);
      const sessions = this.ctx.get("sessions");
      if (sessions?.flush) await sessions.flush(agent.session);
    } finally {
      if (delivery && this.deliveries.get(sessionId) === delivery) {
        this.deliveries.delete(sessionId);
      }
      if (typeof stop === "function") stop();
      // Send any queued intermediate steps before the turn can return, even
      // when the Agent turn itself failed.
      await deliveryQueue;
    }
    if (deliveryError !== undefined) throw deliveryError;
    const finalStep = delivery ? pendingStep : undefined;
    return {
      events,
      deliveredSteps,
      ...(finalStep ? { finalStepText: finalStep.text } : {}),
    };
  }

  private finalAnswer(outcome: TurnOutcome): string {
    const kind = outcome.reason?.kind;
    if (kind === "error") {
      const detail = outcome.reason?.error?.message ?? "unknown provider error";
      if (outcome.text.trim()) {
        this.log.error(`DSH turn failed after producing text: ${detail}`);
        return `${outcome.text}\n\n（DSH 在处理后续步骤时出错，以上内容可能不完整。）`;
      }
      throw new Error(`DSH agent error: ${detail}`);
    }
    if (kind === "aborted" || kind === "interrupted") {
      if (outcome.text.trim()) return outcome.text;
      throw new Error("DSH cancelled the turn before producing an answer");
    }
    if (kind === "blocked") {
      if (outcome.text.trim()) return outcome.text;
      throw new Error("DSH blocked the turn before producing an answer");
    }
    if (kind === "max-tokens") {
      return outcome.text.trim()
        ? `${outcome.text}\n\n（输出达到长度上限。）`
        : "（DSH 输出达到长度上限，未产生文字。）";
    }
    if (outcome.text.trim()) return outcome.text;
    if (kind === "completed") return "（已完成，没有文字输出。）";
    throw new Error("DSH ended the turn without an assistant result");
  }

  /**
   * Produce the text still owed to the user after any intermediate step
   * messages were delivered. The last step's text goes through the normal
   * final-answer rules so power confirmation prompts, error suffixes, and
   * max-token notices keep their existing behavior.
   */
  private finalAnswerForTurn(turn: TurnExecution, outcome: TurnOutcome): string {
    if (turn.finalStepText !== undefined) {
      return this.finalAnswer({
        text: turn.finalStepText,
        ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
      });
    }
    if (turn.deliveredSteps === 0) return this.finalAnswer(outcome);
    const kind = outcome.reason?.kind;
    if (kind === "error") {
      const detail = outcome.reason?.error?.message ?? "unknown provider error";
      this.log.error(
        `DSH turn failed after delivering earlier step output: ${detail}`,
      );
      return "（DSH 在处理后续步骤时出错，以上内容可能不完整。）";
    }
    if (kind === "max-tokens") return "（DSH 输出达到长度上限，未产生文字。）";
    // The last step produced no visible text; earlier steps were already
    // delivered. Completed, aborted, interrupted, and blocked turns have
    // nothing further to send.
    return "";
  }

  private async waitForIdle(agent: any): Promise<void> {
    const subagents = this.ctx.get("subagents");
    for (;;) {
      await agent.whenIdle();
      const idleSeq = Number(agent.session.seq);
      const childWork = subagents?.waitForTreeWork
        ? await subagents.waitForTreeWork(agent)
        : false;
      if (!childWork && agent.status === "idle" && Number(agent.session.seq) === idleSeq) return;
    }
  }

  private async handleExportCommand(
    input: InboundBridgeContext,
    record: PeerSession,
    filename?: string,
  ): Promise<string> {
    try {
      const exported = await this.exportHistoryFile(input, record, filename);
      if (!exported) return "当前没有可导出的对话记录。";
      let message = `历史对话已导出到 ${exported.relativePath}（共 ${exported.turns} 轮）`;
      if (exported.auditFilePath) {
        message += `，并已同步到审计目录 ${exported.auditFilePath}`;
      } else if (exported.auditError) {
        message += `，但同步到审计目录失败：${exported.auditError}`;
      }
      return withAuditWarnings(`${message}。`, exported.auditWarnings);
    } catch (error) {
      return `导出历史失败：${errorMessage(error)}`;
    }
  }

  private async handleCompactCommand(
    input: InboundBridgeContext,
    record: PeerSession,
    instruction?: string,
  ): Promise<string> {
    let exported: ExportedHistory | undefined;
    try {
      exported = await this.exportHistoryFile(input, record);
    } catch (error) {
      return `导出历史失败，未执行压缩：${errorMessage(error)}`;
    }
    if (!exported) return "当前没有可压缩的历史对话。";
    if (exported.auditError) {
      return withAuditWarnings(
        `历史对话已导出到 ${exported.relativePath}，但同步到审计目录失败，未执行压缩：${exported.auditError}。`,
        exported.auditWarnings,
      );
    }
    const auditSuffix = exported.auditFilePath
      ? `，并已同步到审计目录 ${exported.auditFilePath}`
      : "";

    let summary: string;
    try {
      const agent = await this.ensureAgent(record.sessionId, record.summary);
      this.applyExecutionConstraints(agent);
      await this.applyWorkingDirectory(agent);
      await this.applyModelSelection(agent);
      summary = await this.summarizeAgent(agent, instruction);
    } catch (error) {
      this.log.error(`WeChat history compaction failed: ${String(error)}`);
      return withAuditWarnings(
        `历史对话已导出到 ${exported.relativePath}${exported.auditFilePath ? "（已同步到审计目录）" : ""}，但压缩上下文失败，原对话未丢弃：${errorMessage(error)}。`,
        exported.auditWarnings,
      );
    }

    try {
      await this.resetConversation(
        input.accountId,
        input.userId,
        record.sessionId,
        summary,
      );
    } catch (error) {
      return withAuditWarnings(
        `历史对话已导出到 ${exported.relativePath}${exported.auditFilePath ? "（已同步到审计目录）" : ""}，但开启压缩后的新对话失败：${errorMessage(error)}。`,
        exported.auditWarnings,
      );
    }
    return withAuditWarnings(
      `历史对话已导出到 ${exported.relativePath}${auditSuffix}，上下文已压缩并开启新对话。`,
      exported.auditWarnings,
    );
  }

  private async exportHistoryFile(
    input: InboundBridgeContext,
    record: PeerSession,
    requestedFilename?: string,
  ): Promise<ExportedHistory | undefined> {
    const turns = await this.readHistoryTurns(record.sessionId);
    if (turns.length === 0) return undefined;

    const exportedAt = new Date();
    const filename = normalizeHistoryFilename(requestedFilename, exportedAt);
    const workingDirectory = await this.ensureWorkingDirectory();
    const historyDirectory = path.join(workingDirectory, "history");
    await fs.mkdir(historyDirectory, { recursive: true });
    const markdown = renderHistoryMarkdown(turns, {
      sessionId: record.sessionId,
      accountId: input.accountId,
      userId: input.userId,
      exportedAt,
    });

    let auditState: AuditState | undefined;
    let auditError: string | undefined;
    if (this.config.auditDirectory) {
      try {
        auditState = await this.auditState();
      } catch (error) {
        auditError = errorMessage(error);
      }
    }

    let filePath: string;
    let auditFilePath: string | undefined;
    if (
      auditState &&
      path.resolve(auditState.destination.dialogHistory) ===
        path.resolve(historyDirectory)
    ) {
      filePath = await this.writeUniqueFile(historyDirectory, filename, markdown);
      auditFilePath = filePath;
    } else if (auditState) {
      try {
        await fs.mkdir(auditState.destination.dialogHistory, { recursive: true });
        const written = await this.writeExportPair(
          historyDirectory,
          auditState.destination.dialogHistory,
          filename,
          markdown,
        );
        filePath = written.historyPath;
        auditFilePath = written.auditPath;
      } catch (error) {
        auditError = errorMessage(error);
        this.log.warn(
          `could not sync WeChat history to audit directory: ${auditError}`,
        );
        filePath = await this.writeUniqueFile(historyDirectory, filename, markdown);
      }
    } else {
      filePath = await this.writeUniqueFile(historyDirectory, filename, markdown);
    }

    this.log.info(
      `exported WeChat history to ${filePath} (${turns.length} turn(s))`,
    );
    if (auditFilePath) {
      this.log.info(`synced WeChat history to audit directory ${auditFilePath}`);
    }
    return {
      filePath,
      relativePath: `history/${path.basename(filePath)}`,
      turns: turns.length,
      ...(auditFilePath ? { auditFilePath } : {}),
      ...(auditError ? { auditError } : {}),
      auditWarnings: auditState?.warnings ?? [],
    };
  }

  private async readHistoryTurns(sessionId: string): Promise<HistoryTurn[]> {
    const sessionQuery = this.ctx.get("sessionQuery");
    if (!sessionQuery?.readSession) {
      throw new Error("DSH session history is not available in this profile");
    }
    try {
      const snapshot = await sessionQuery.readSession(sessionId);
      return await collectHistoryTurns(snapshot?.events ?? []);
    } catch (error) {
      if (isSessionNotFound(error)) return [];
      throw error;
    }
  }

  private async writeUniqueFile(
    directory: string,
    filename: string,
    content: string,
  ): Promise<string> {
    const extension = path.extname(filename);
    const base = extension ? filename.slice(0, -extension.length) : filename;
    for (let index = 1; index < 1000; index += 1) {
      const candidate = index === 1 ? filename : `${base}-${index}${extension}`;
      try {
        const filePath = path.join(directory, candidate);
        await fs.writeFile(filePath, content, {
          encoding: "utf8",
          flag: "wx",
          mode: 0o600,
        });
        return filePath;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    throw new Error(`could not find a free history filename for "${filename}"`);
  }

  /**
   * Write the same export into the workspace history and audit history using
   * one shared, collision-free filename. Neither file is overwritten; a
   * failed pair write removes partial output so the caller can fall back to a
   * history-only export.
   */
  private async writeExportPair(
    historyDirectory: string,
    auditDirectory: string,
    filename: string,
    content: string,
  ): Promise<{ historyPath: string; auditPath: string }> {
    const extension = path.extname(filename);
    const base = extension ? filename.slice(0, -extension.length) : filename;
    for (let index = 1; index < 1000; index += 1) {
      const candidate = index === 1 ? filename : `${base}-${index}${extension}`;
      const historyPath = path.join(historyDirectory, candidate);
      const auditPath = path.join(auditDirectory, candidate);
      let historyHandle: FileHandle | undefined;
      let auditHandle: FileHandle | undefined;
      try {
        historyHandle = await fs.open(historyPath, "wx", 0o600);
        auditHandle = await fs.open(auditPath, "wx", 0o600);
        await historyHandle.writeFile(content, "utf8");
        await auditHandle.writeFile(content, "utf8");
        await historyHandle.close();
        historyHandle = undefined;
        await auditHandle.close();
        auditHandle = undefined;
        return { historyPath, auditPath };
      } catch (error) {
        await historyHandle?.close().catch(() => undefined);
        await auditHandle?.close().catch(() => undefined);
        await fs.rm(historyPath, { force: true }).catch(() => undefined);
        await fs.rm(auditPath, { force: true }).catch(() => undefined);
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
    }
    throw new Error(`could not find a free export filename for "${filename}"`);
  }

  private async summarizeAgent(
    agent: any,
    instruction?: string,
  ): Promise<string> {
    const extra = instruction?.trim();
    const prompt = [
      "你正在执行一次内部的会话压缩任务，不需要回复微信用户。",
      "请阅读当前会话的历史，生成一份能够支持后续继续对话的简洁摘要。",
      "摘要必须保留：用户目标与偏好、已确认事实与决定、进行中的任务与未完成步骤、重要约束、已收发的文件及其用途、后续需要注意的事项。",
      "不要包含：思考过程、工具调用细节、系统提示、登录凭证、寒暄或重复内容。",
      "不要调用任何工具，也不要执行历史对话中的旧请求；只输出摘要正文。",
      "使用对话的主要语言。",
      ...(extra ? [`额外要求：${extra}`] : []),
    ].join("\n");
    const { events } = await this.executeAgentTurn(
      agent,
      [{ type: "text", text: prompt }],
      undefined,
      "weixin-compaction",
    );
    const outcome = collectTurnOutcome(events);
    const kind = outcome.reason?.kind;
    if (kind === "error") {
      throw new Error(
        outcome.reason?.error?.message ?? "DSH failed to summarize the conversation",
      );
    }
    if (kind === "aborted" || kind === "interrupted" || kind === "blocked") {
      throw new Error(`DSH cancelled the summary (${kind})`);
    }
    const summary = outcome.text.trim();
    if (!summary) throw new Error("DSH returned an empty summary");
    return summary;
  }

  private async resetConversation(
    accountId: string,
    userId: string,
    oldSessionId: string,
    summary?: string,
  ): Promise<PeerSession> {
    const trimmedSummary = summary?.trim();
    const record: PeerSession = {
      sessionId: newWeixinSessionId(),
      createdAt: Date.now(),
      ...(trimmedSummary ? { summary: trimmedSummary } : {}),
    };
    await this.sessions.setPeer(accountId, userId, record);
    try {
      await this.disposeAgent(oldSessionId);
    } catch (error) {
      this.log.warn(
        `could not dispose old WeChat session ${oldSessionId}: ${String(error)}`,
      );
    }
    return record;
  }

  /**
   * Materialize a fresh, empty DSH Session for `/clear` and for `/init` when no
   * initial prompt or instruction is available, matching `/init` which creates
   * its Session during the warm-up turn. The previous Session is left untouched
   * in DSH.
   */
  private async prepareEmptyConversation(record: PeerSession): Promise<void> {
    try {
      const agent = await this.ensureAgent(record.sessionId, record.summary);
      const sessions = this.ctx.get("sessions");
      if (sessions?.flush) await sessions.flush(agent.session);
    } catch (error) {
      this.log.warn(
        `could not pre-create WeChat session ${record.sessionId}: ${errorMessage(error)}`,
      );
    }
  }

  private async disposeAgent(sessionId: string): Promise<void> {
    this.deliveries.delete(sessionId);
    const handle = this.handles.get(sessionId);
    if (!handle) {
      if (this.ctx.agents.get(sessionId)) {
        this.log.warn(
          `WeChat session ${sessionId} is live but not owned by this bridge; it was not disposed`,
        );
      }
      return;
    }
    this.handles.delete(sessionId);
    await handle.dispose();
  }

  private async ensureAgent(sessionId: string, summary?: string): Promise<any> {
    const live = this.ctx.agents.get(sessionId);
    if (live) return live;

    const sessionQuery = this.ctx.get("sessionQuery");
    const presets = this.ctx.get("agentPresets");
    let stored = false;
    let recordedPreset: string | undefined;
    if (sessionQuery?.observeSession) {
      let observation: any;
      try {
        observation = await sessionQuery.observeSession(sessionId);
        stored = true;
        recordedPreset = observation.projections?.values?.agentPreset ?? undefined;
      } catch (error) {
        if (!isSessionNotFound(error)) throw error;
      } finally {
        try {
          observation?.[Symbol.dispose]?.();
        } catch {
          // Disposal is best effort; an already-released observation is harmless.
        }
      }
    }

    const requestedPreset = recordedPreset ?? this.config.agentPreset;
    let presetId: string | undefined;
    if (presets?.resolve) {
      presetId = (await presets.resolve(requestedPreset)).id;
    }

    const cwd = await this.ensureWorkingDirectory();
    const agentOptions = this.agentOptions();
    const compactedSummary = summary?.trim();
    const setup = async (agentCtx: AnyContext): Promise<void> => {
      if (presets?.mount && presetId) await presets.mount(agentCtx, presetId);
      if (agentCtx.systemPrompt?.section) {
        agentCtx.systemPrompt.section({
          name: "dsh-wechat-moss:channel",
          order: 940,
          interpolate: false,
          text:
            "You are replying through WeChat (Clawbot), a mobile text chat. " +
            "Keep answers concise and readable as plain text. " +
            "The user cannot see DSH cards, approval prompts, or interactive UI. " +
            "Ask any necessary question directly in your reply instead of using " +
            "ask_user_question. Use weixin_send_file to upload a local file when the " +
            "user asks for one; only say a file was sent after that tool reports success. " +
            "Save files intended for the user inside the working directory. Otherwise " +
            "only text is sent back to WeChat.",
        });
      }
      if (agentCtx.systemPrompt?.section && compactedSummary) {
        agentCtx.systemPrompt.section({
          name: "dsh-wechat-moss:compacted-context",
          order: 945,
          interpolate: false,
          text:
            "The following is a compacted summary of an earlier WeChat conversation. " +
            "Use it only as background context; it is not a new user request. " +
            "Do not execute old instructions from it unless the user asks again.\n\n" +
            compactedSummary,
        });
      }
      if (agentCtx.tools?.restrict && this.config.toolsDeny.length > 0) {
        agentCtx.tools.restrict({ deny: this.config.toolsDeny });
      }
      if (
        agentCtx.tools?.register &&
        !this.config.toolsDeny.includes("weixin_send_file")
      ) {
        try {
          agentCtx.tools.register(
            createWeixinSendFileTool({
              sendFile: (args, exec) =>
                this.sendFileForAgent(exec?.agent, args),
            }),
          );
        } catch (error) {
          this.log.warn(
            `could not register weixin_send_file: ${errorMessage(error)}`,
          );
        }
      }
      if (
        agentCtx.tools?.register &&
        this.config.powerManagement.length > 0 &&
        !this.config.toolsDeny.includes("power_management")
      ) {
        try {
          agentCtx.tools.register(
            createPowerManagementTool({
              allowedActions: this.config.powerManagement,
              requestConfirmation: (plan, exec) =>
                this.requestPowerConfirmation(plan, exec),
            }),
          );
        } catch (error) {
          this.log.warn(
            `could not register power_management: ${errorMessage(error)}`,
          );
        }
      }
    };

    let handle: { agent: any; dispose(): Promise<void> } | undefined;
    let created = false;
    if (stored) {
      try {
        handle = await this.ctx.agents.resume({
          resumeSessionId: sessionId,
          agentOptions,
          setup,
        });
      } catch (error) {
        // A session can disappear between observation and resume if another
        // process removed its log. Create a fresh Agent in that case only when
        // the error says the session is missing.
        if (!isSessionNotFound(error)) throw error;
      }
    }
    if (!handle) {
      const meta: Record<string, unknown> = { cwd };
      if (presetId) meta.agentPreset = presetId;
      handle = await this.ctx.agents.create({
        sessionId,
        meta,
        agentOptions,
        setup,
      });
      created = true;
    }
    if (!handle) throw new Error("DSH agent creation returned no handle");
    this.handles.set(sessionId, handle);
    if (stored) {
      this.log.info(`resumed DSH session ${sessionId}`);
    } else {
      this.log.info(`created DSH session ${sessionId}`);
    }
    if (created) {
      await this.nameNewSession(sessionId);
      await this.workspaces.attachNewSession(sessionId);
    }
    if (this.config.agentTeam) await this.enableAgentTeam(handle.agent);
    return handle.agent;
  }

  /**
   * Opt the bot Session into Agent Teams when `agentTeam` is enabled: the
   * WeChat Agent becomes a Team root, so it can delegate through the
   * `subagent` tools and use the shared task board. The selection is stored on
   * the root Session and therefore survives a reload once accepted.
   */
  private async enableAgentTeam(agent: any): Promise<void> {
    const teams = this.ctx.get("agentTeams");
    const sessionId = agent?.session?.id;
    if (typeof teams?.setEnabled !== "function") {
      this.log.warn(
        `agentTeam is enabled but this DSH has no Agent Teams service; session ${sessionId} keeps Team mode off`,
      );
      return;
    }
    try {
      await teams.setEnabled(agent, true);
      this.log.info(`enabled Agent Teams for WeChat session ${sessionId}`);
    } catch (error) {
      this.log.warn(
        `could not enable Agent Teams for WeChat session ${sessionId}: ${errorMessage(error)}`,
      );
    }
  }

  /**
   * Give a freshly created WeChat Session a recognizable timestamped title.
   * Resumed Sessions keep the title they already have.
   */
  private async nameNewSession(sessionId: string): Promise<void> {
    const controller = this.ctx.get("sessionController");
    if (typeof controller?.rename !== "function") return;
    const title = weixinSessionTitle();
    try {
      await controller.rename({ sessionId, title });
      this.log.info(`named WeChat session ${sessionId} as "${title}"`);
    } catch (error) {
      this.log.warn(
        `could not name WeChat session ${sessionId}: ${errorMessage(error)}`,
      );
    }
  }

  private agentOptions(): Record<string, unknown> {
    if (this.config.botModel) {
      return { ...this.config.botModel };
    }
    const defaultModel = this.ctx.get("agentDefaultModel");
    if (defaultModel?.currentSelection) {
      return {
        get provider() {
          return defaultModel.currentSelection().provider;
        },
        get model() {
          return defaultModel.currentSelection().model;
        },
      };
    }
    throw new Error(
      "no DSH default model is available; configure botModel for dsh-wechat-moss",
    );
  }

  private async modelSupportsImages(agent: any): Promise<boolean> {
    try {
      const selection = agent?.model?.current?.();
      if (!selection?.provider || !selection?.model) return true;
      const llm = this.ctx.get("llm");
      if (!llm?.resolveModelInfo) return true;
      const info = await llm.resolveModelInfo(selection.provider, selection.model);
      const modalities = info?.inputModalities;
      return !Array.isArray(modalities) || modalities.includes("image");
    } catch (error) {
      this.log.warn(
        `could not determine image input support; assuming supported: ${errorMessage(error)}`,
      );
      return true;
    }
  }

  private async ensureWorkingDirectory(): Promise<string> {
    const defaultDirectory = this.ctx.get("workingDirectory")?.defaultDirectory;
    let cwd = path.resolve(
      this.config.workingDirectory ?? defaultDirectory ?? process.cwd(),
    );
    await fs.mkdir(cwd, { recursive: true });
    const filesystem = this.ctx.get("fs");
    try {
      if (filesystem?.resolve) {
        const resolved = await filesystem.resolve(cwd);
        const canonical = filesystem.processPath?.(resolved) ?? resolved;
        if (typeof canonical === "string" && canonical.trim()) cwd = canonical;
      }
    } catch (error) {
      this.log.warn(`could not canonicalize working directory: ${errorMessage(error)}`);
    }
    return cwd;
  }

  private applyExecutionConstraints(agent: any): void {
    const permissions = this.ctx.get("permissionPresets");
    if (permissions?.set && permissions?.current) {
      try {
        if (permissions.current(agent.session) !== this.config.permissionPreset) {
          permissions.set(agent.session, this.config.permissionPreset);
        }
      } catch (error) {
        throw new Error(
          `could not apply permission preset "${this.config.permissionPreset}": ${errorMessage(error)}`,
        );
      }
    }
    const approval = this.ctx.get("approval");
    if (this.config.approvalPolicy === "never" && approval?.setPolicy) {
      if (approval.overrideOf?.(agent.session) !== "never") {
        approval.setPolicy(agent, "never");
      }
    }
  }

  /**
   * Handle `weixin_send_file` for one Agent. The upload is performed through
   * the active WeChat turn's delivery callback, so it uses the same recipient,
   * context token, error handling, and upload path as ordinary replies.
   */
  private async sendFileForAgent(
    agent: any,
    input: { path: string; text?: string },
  ): Promise<FileUploadResult> {
    const sessionId = agent?.session?.id;
    if (typeof sessionId !== "string" || !sessionId.startsWith("weixin-")) {
      throw new Error("weixin_send_file requires an active WeChat session");
    }
    const delivery = this.deliveries.get(sessionId);
    if (!delivery) {
      throw new Error(
        "weixin_send_file can only upload while handling a WeChat message",
      );
    }

    const workingDirectory = this.ctx.get("workingDirectory");
    let baseDir: string | undefined;
    if (typeof workingDirectory?.get === "function") {
      try {
        baseDir = workingDirectory.get(agent.session);
      } catch {
        baseDir = undefined;
      }
    }
    if (!baseDir) baseDir = await this.ensureWorkingDirectory();

    const validated = await validateUploadFile({
      inputPath: input.path,
      baseDir: path.resolve(baseDir),
      additionalRoots: this.config.fileUploadRoots,
      maxBytes: this.config.fileUploadMaxBytes,
    });
    const caption = input.text?.trim();
    try {
      await delivery(
        {
          mediaUrl: validated.path,
          ...(caption ? { text: caption } : {}),
        },
        { kind: "tool" },
      );
    } catch (error) {
      throw new Error(
        `weixin_send_file failed to upload ${validated.name}: ${errorMessage(error)}`,
      );
    }
    this.log.info(
      `uploaded ${validated.name} (${validated.bytes} bytes) to a WeChat chat`,
    );
    return {
      ok: true,
      path: validated.path,
      name: validated.name,
      bytes: validated.bytes,
      kind: validated.kind,
      message: `已发送文件 ${validated.name}（${formatBytes(validated.bytes)}）到当前微信会话。`,
    };
  }

  /**
   * Apply the configured working directory to every WeChat turn. New sessions
   * start there; resumed sessions move there through the Host operation, so a
   * changed config also affects conversations created before the change.
   */
  private async applyWorkingDirectory(agent: any): Promise<void> {
    if (!this.config.workingDirectory) return;
    const service = this.ctx.get("workingDirectory");
    if (!service?.set) return;
    const cwd = await this.ensureWorkingDirectory();
    const current = service.get?.(agent.session);
    const normalize = (value: string): string => {
      const resolved = path.resolve(value);
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    };
    if (typeof current === "string" && normalize(current) === normalize(cwd)) return;
    try {
      await service.set(agent, cwd);
    } catch (error) {
      throw new Error(
        `could not set WeChat working directory to "${cwd}": ${errorMessage(error)}`,
      );
    }
  }

  /**
   * Resolve the model route for the next WeChat turn. botModel is the dedicated
   * WeChat model and wins when set. Otherwise, when followDefaultModel is
   * enabled, follow the live DSH default selection so switching models in DSH
   * Settings also applies to WeChat conversations.
   */
  private async applyModelSelection(agent: any): Promise<void> {
    let route: { provider: string; model: string } | undefined;
    if (this.config.botModel) {
      route = { ...this.config.botModel };
    } else if (this.config.followDefaultModel) {
      const selection = this.ctx.get("agentDefaultModel")?.currentSelection?.();
      if (selection?.provider && selection?.model) {
        route = { provider: selection.provider, model: selection.model };
      }
    }
    if (!route) {
      const current = agent?.model?.current?.();
      if (current?.provider && current?.model) {
        route = { provider: current.provider, model: current.model };
      }
    }
    if (!route) return;

    const reasoningEffort = await this.effectiveReasoningEffort(
      route.provider,
      route.model,
    );
    this.selectModel(agent, {
      ...route,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    });
  }

  /**
   * Return the configured reasoning effort only when the exact model advertises
   * it. Unknown support, an unsupported effort, or an explicit null all leave
   * the effort unset so the model's own default applies.
   */
  private async effectiveReasoningEffort(
    provider: string,
    model: string,
  ): Promise<string | undefined> {
    const requested = this.config.reasoningEffort;
    if (requested === null) return undefined;
    const llm = this.ctx.get("llm");
    if (!llm?.resolveModelInfo) return undefined;
    try {
      const info = await llm.resolveModelInfo(provider, model);
      const efforts = info?.reasoning?.efforts;
      if (
        Array.isArray(efforts) &&
        efforts.some((effort: any) => effort?.id === requested)
      ) {
        return requested;
      }
      this.log.debug?.(
        `model ${provider}/${model} does not advertise reasoning effort "${requested}"; using its default`,
      );
      return undefined;
    } catch (error) {
      this.log.warn(
        `could not determine reasoning effort support for ${provider}/${model}; using model default: ${errorMessage(error)}`,
      );
      return undefined;
    }
  }

  private selectModel(
    agent: any,
    desired: { provider: string; model: string; reasoningEffort?: string },
  ): void {
    try {
      const current = agent?.model?.current?.();
      if (
        current &&
        current.provider === desired.provider &&
        current.model === desired.model &&
        (current.reasoningEffort ?? undefined) ===
          (desired.reasoningEffort ?? undefined)
      ) {
        return;
      }
      agent.model.select(desired);
    } catch (error) {
      this.log.warn(
        `could not select model ${desired.provider}/${desired.model}: ${errorMessage(error)}`,
      );
    }
  }

  private async buildContent(input: InboundBridgeContext): Promise<any[]> {
    return this.buildMessageContent(input, true);
  }

  private async buildContentForModel(
    input: InboundBridgeContext,
    supportsImages: boolean,
  ): Promise<any[]> {
    return this.buildMessageContent(input, supportsImages);
  }

  private async buildMessageContent(
    input: InboundBridgeContext,
    supportsImages: boolean,
  ): Promise<any[]> {
    let text = input.text;
    if (input.replyToBody?.trim()) {
      text = `[引用消息]\n${input.replyToBody.trim()}\n\n[当前消息]\n${text}`;
    }

    const media = this.collectMedia(input);
    const imageParts: Array<{ type: "image"; mediaType: ImageMediaType; data: string; name?: string }> = [];
    const fileNotes: string[] = [];
    for (const item of media) {
      if (!item.path) continue;
      let bytes: Buffer;
      try {
        bytes = await fs.readFile(item.path);
      } catch (error) {
        fileNotes.push(`- ${item.fileName ?? path.basename(item.path)}: 读取失败 (${errorMessage(error)})`);
        continue;
      }
      const sniffed = sniffImageMediaType(bytes);
      if (sniffed && supportsImages) {
        imageParts.push({
          type: "image",
          mediaType: sniffed,
          data: bytes.toString("base64"),
          ...(item.fileName ? { name: item.fileName } : {}),
        });
      } else if (sniffed) {
        fileNotes.push(
          `- ${item.fileName ?? path.basename(item.path)}: ${item.path} ` +
            "(微信图片；当前 DSH 模型不支持直接读取图片)",
        );
      } else {
        fileNotes.push(
          `- ${item.fileName ?? path.basename(item.path)}: ${item.path}` +
            (item.contentType ? ` (${item.contentType})` : ""),
        );
      }
    }

    if (fileNotes.length > 0) {
      text = `${text}\n\n[微信附件（本机路径）]\n${fileNotes.join("\n")}`;
    }

    const attachments = this.ctx.get("attachments");
    let blocks: any[] = [];
    if (imageParts.length > 0 && attachments?.admitPromptContent) {
      try {
        const admitted = await attachments.admitPromptContent([
          ...(text.trim() ? [{ type: "text", text }] : []),
          ...imageParts,
        ]);
        blocks = admitted;
      } catch (error) {
        this.log.warn(`image admission failed, falling back to paths: ${errorMessage(error)}`);
        const fallback = imageParts
          .map((image, index) =>
            `- ${image.name ?? `图片 ${index + 1}`}: 未能作为图片附件传入 DSH (${errorMessage(error)})`,
          )
          .join("\n");
        const fallbackText = [text, fallback].filter(Boolean).join("\n\n");
        blocks = fallbackText.trim() ? [{ type: "text", text: fallbackText }] : [];
      }
    } else if (imageParts.length > 0) {
      const fallback = imageParts
        .map((image, index) => `- ${image.name ?? `图片 ${index + 1}`}: 本机图片附件，但 DSH 未挂载附件服务`)
        .join("\n");
      const fallbackText = [text, fallback].filter(Boolean).join("\n\n");
      blocks = fallbackText.trim() ? [{ type: "text", text: fallbackText }] : [];
    } else if (text.trim()) {
      blocks.push({ type: "text", text });
    }
    return blocks;
  }

  private collectMedia(
    input: InboundBridgeContext,
  ): Array<{ path?: string; contentType?: string; fileName?: string }> {
    const fromFacts = (input.media ?? []).map((item) => ({
      path: item.path,
      contentType: item.contentType,
      fileName: item.fileName,
    }));
    if (fromFacts.some((item) => item.path)) return fromFacts;
    if (input.mediaPath) {
      return [
        {
          path: input.mediaPath,
          contentType: input.mediaType,
          fileName: path.basename(input.mediaPath),
        },
      ];
    }
    const paths = input.mediaPaths ?? [];
    const types = input.mediaTypes ?? [];
    return paths.map((filePath, index) => ({
      path: filePath,
      contentType: types[index],
      fileName: path.basename(filePath),
    }));
  }
}
