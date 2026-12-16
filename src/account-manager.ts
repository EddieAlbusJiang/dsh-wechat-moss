import path from "node:path";

import type { ResolvedWeixinConfig } from "./config.js";
import { buildTransportConfig } from "./config.js";
import { createChannelRuntime } from "./channel-runtime.js";
import type { BridgeLogger } from "./log.js";
import type { AgentBridge } from "./agent-bridge.js";
import {
  listWeixinAccountIds,
  resolveWeixinAccount,
} from "./vendor/openclaw-weixin/src/auth/accounts.js";
import { notifyStart, notifyStop } from "./vendor/openclaw-weixin/src/api/api.js";
import {
  clearContextTokensForAccount,
  restoreContextTokens,
} from "./vendor/openclaw-weixin/src/messaging/inbound.js";
import {
  deactivateQuoteStoreAccount,
  initializeQuoteStore,
} from "./vendor/openclaw-weixin/src/messaging/quote-store.js";
import { monitorWeixinProvider } from "./vendor/openclaw-weixin/src/monitor/monitor.js";

type AnyContext = any;

type RunningAccount = {
  controller: AbortController;
  promise: Promise<void>;
  status: {
    running: boolean;
    lastStartAt?: number;
    lastEventAt?: number;
    lastInboundAt?: number;
    lastError?: string | null;
  };
};

/**
 * Owns the lifecycle of the long-poll loop for every linked WeChat account.
 * Credentials, cursor journals, and quote caches stay in the vendored store.
 */
export class AccountManager {
  private readonly running = new Map<string, RunningAccount>();
  private readonly lastErrors = new Map<string, string>();
  private readonly starting = new Set<string>();
  private readonly stateDir: string;
  private readonly transportConfig: Record<string, unknown>;
  private disposed = false;

  constructor(
    private readonly ctx: AnyContext,
    private readonly config: ResolvedWeixinConfig,
    private readonly bridge: AgentBridge,
    private readonly log: BridgeLogger,
    stateDir: string,
  ) {
    this.stateDir = stateDir;
    this.transportConfig = buildTransportConfig(
      config,
      listWeixinAccountIds({}),
      stateDir,
    );
  }

  accountIds(): string[] {
    return listWeixinAccountIds(this.transportConfig);
  }

  status(): Array<{
    accountId: string;
    configured: boolean;
    enabled: boolean;
    running: boolean;
    lastEventAt?: number;
    lastInboundAt?: number;
    lastError?: string | null;
  }> {
    return this.accountIds().map((accountId) => {
      const account = resolveWeixinAccount(this.transportConfig, accountId);
      const runtime = this.running.get(accountId);
      return {
        accountId,
        configured: account.configured,
        enabled: account.enabled,
        running: Boolean(runtime?.status.running),
        ...(runtime?.status.lastEventAt === undefined
          ? {}
          : { lastEventAt: runtime.status.lastEventAt }),
        ...(runtime?.status.lastInboundAt === undefined
          ? {}
          : { lastInboundAt: runtime.status.lastInboundAt }),
        ...(runtime?.status.lastError !== undefined
          ? { lastError: runtime.status.lastError }
          : this.lastErrors.has(accountId)
            ? { lastError: this.lastErrors.get(accountId) }
            : {}),
      };
    });
  }

  /** Start every configured account. Transient start failures are logged, not thrown. */
  async startAll(): Promise<void> {
    if (this.disposed) return;
    for (const accountId of this.accountIds()) {
      try {
        await this.start(accountId);
      } catch (error) {
        this.lastErrors.set(accountId, String(error));
        this.log.error(`failed to start WeChat account ${accountId}: ${String(error)}`);
      }
    }
  }

  /**
   * Start accounts linked while this instance was already running (for example
   * by the CLI) without retrying accounts that failed with a stored error.
   */
  async ensureRunning(): Promise<void> {
    if (this.disposed) return;
    for (const accountId of this.accountIds()) {
      if (this.running.get(accountId)?.status.running) continue;
      if (this.starting.has(accountId) || this.lastErrors.has(accountId)) continue;
      try {
        await this.start(accountId);
      } catch (error) {
        this.lastErrors.set(accountId, String(error));
        this.log.error(`failed to start WeChat account ${accountId}: ${String(error)}`);
      }
    }
  }

  async start(accountId: string): Promise<void> {
    if (this.disposed) return;
    if (this.starting.has(accountId) || this.running.get(accountId)?.status.running) return;
    this.starting.add(accountId);
    try {
      const account = resolveWeixinAccount(this.transportConfig, accountId);
      if (!account.enabled) {
        this.log.info(`account ${accountId} is disabled; not starting`);
        return;
      }
      if (!account.configured) {
        this.log.info(`account ${accountId} has no token yet`);
        return;
      }

      const controller = new AbortController();
      this.lastErrors.delete(accountId);
      const runtime: RunningAccount = {
        controller,
        promise: Promise.resolve(),
        status: { running: true, lastStartAt: Date.now(), lastError: null },
      };
      this.running.set(accountId, runtime);

      restoreContextTokens(accountId);
      try {
        await initializeQuoteStore(this.transportConfig, accountId);
      } catch (error) {
        // Message delivery must still work if the optional quote cache is unavailable.
        this.log.warn(`quote cache unavailable for ${accountId}: ${String(error)}`);
      }

      try {
        const response = await notifyStart({
          baseUrl: account.baseUrl,
          token: account.token,
        });
        if (response.ret !== undefined && response.ret !== 0) {
          this.log.warn(`notifyStart account=${accountId} ret=${response.ret} errmsg=${response.errmsg ?? ""}`);
        }
      } catch (error) {
        this.log.warn(`notifyStart failed for ${accountId} (ignored): ${String(error)}`);
      }

      const channelRuntime = createChannelRuntime({
        ctx: this.ctx,
        log: this.log,
        bridge: this.bridge,
        config: {
          errorNotices: this.config.errorNotices,
          replyProgressMessages: this.config.replyProgressMessages,
        },
        stateDir: this.stateDir,
        accountId,
      });

      const run = monitorWeixinProvider({
        baseUrl: account.baseUrl,
        cdnBaseUrl: account.cdnBaseUrl,
        token: account.token,
        accountId,
        config: this.transportConfig,
        runtime: {
          log: (message) => this.log.info(`[${accountId}] ${message}`),
          error: (message) => this.log.error(`[${accountId}] ${message}`),
        },
        channelRuntime,
        abortSignal: controller.signal,
        setStatus: (next: any) => {
          if (next.running !== undefined) runtime.status.running = Boolean(next.running);
          if (next.lastStartAt !== undefined) runtime.status.lastStartAt = next.lastStartAt;
          if (next.lastEventAt !== undefined) runtime.status.lastEventAt = next.lastEventAt;
          if (next.lastInboundAt !== undefined) runtime.status.lastInboundAt = next.lastInboundAt;
          if (next.lastError !== undefined) runtime.status.lastError = next.lastError;
        },
      });

      runtime.promise = run
        .catch((error) => {
          runtime.status.lastError = String(error);
          this.lastErrors.set(accountId, String(error));
          this.log.error(`WeChat monitor stopped for ${accountId}: ${String(error)}`);
        })
        .finally(() => {
          runtime.status.running = false;
          if (this.running.get(accountId) === runtime) this.running.delete(accountId);
        });

      this.log.info(`WeChat monitor started for account ${accountId}`);
    } finally {
      this.starting.delete(accountId);
    }
  }

  async stop(accountId: string): Promise<void> {
    const runtime = this.running.get(accountId);
    if (!runtime) return;
    runtime.controller.abort();
    await runtime.promise.catch(() => undefined);
    this.running.delete(accountId);
    deactivateQuoteStoreAccount(accountId);
    const account = resolveWeixinAccount(this.transportConfig, accountId);
    if (account.configured && account.token) {
      try {
        await notifyStop({ baseUrl: account.baseUrl, token: account.token });
      } catch (error) {
        this.log.warn(`notifyStop failed for ${accountId}: ${String(error)}`);
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.allSettled(this.accountIds().map((id) => this.stop(id)));
  }

  // Keeps the import tree explicit for account cleanup after re-login.
  clearContextTokens(accountId: string): void {
    clearContextTokensForAccount(accountId);
  }

  get stateLocation(): string {
    return path.join(this.stateDir, "openclaw-weixin");
  }
}
