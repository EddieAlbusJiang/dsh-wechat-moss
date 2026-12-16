import { randomBytes, randomUUID } from "node:crypto";
import QRCode from "qrcode";

import type { ResolvedWeixinConfig } from "./config.js";
import type { BridgeLogger } from "./log.js";
import { normalizeAccountId } from "./shims/account-id.js";
import {
  DEFAULT_BASE_URL,
  loadWeixinAccount,
  clearStaleAccountsForUserId,
  registerWeixinAccountId,
  saveWeixinAccount,
} from "./vendor/openclaw-weixin/src/auth/accounts.js";
import {
  DEFAULT_ILINK_BOT_TYPE,
  getWeixinLoginState,
  startWeixinLoginWithQr,
  waitForWeixinLogin,
} from "./vendor/openclaw-weixin/src/auth/login-qr.js";
import { clearContextTokensForAccount } from "./vendor/openclaw-weixin/src/messaging/inbound.js";
import type {
  LoginStartResult,
  LoginView,
} from "./login-types.js";

type PendingCode = {
  resolve(code: string): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};

type LoginRecord = {
  token: string;
  sessionKey: string;
  qrUrl: string;
  startedAt: number;
  finished: boolean;
  success?: boolean;
  accountId?: string;
  message: string;
  userMessage?: string;
  pendingCode?: string;
  waiter?: PendingCode;
};

export interface LoginManagerOptions {
  config: ResolvedWeixinConfig;
  log: BridgeLogger;
  /** Base URL of this DSH Web instance, when one is mounted. */
  pageBaseUrl: () => string | undefined;
  onConnected(accountId: string): Promise<void> | void;
}

const STATUS_TEXT: Record<string, string> = {
  wait: "请使用微信扫描二维码，并在手机上确认。",
  scaned: "已扫码，请在手机上确认连接。",
  scaned_but_redirect: "正在切换到微信登录节点…",
  need_verifycode: "本次登录需要输入手机微信上显示的数字验证码。",
  confirmed_but_need_verifycode: "本次登录需要输入手机微信上显示的数字验证码。",
  verify_code_blocked: "验证码输入错误次数过多，请重新发起登录。",
  expired: "二维码已过期，正在刷新…",
  binded_redirect: "该微信账号已经绑定过此机器人。",
  confirmed: "已确认，正在完成登录…",
};

function safeUserMessage(input: string | undefined): string {
  if (!input) return "";
  return input
    .replace(/https?:\/\/\S+/gi, "[链接]")
    .replace(/[a-f0-9]{24,}/gi, "[标识]")
    .slice(0, 300);
}

function withLoginToken(baseUrl: string, token: string): string {
  const url = new URL(
    "weixin/login",
    baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`,
  );
  url.searchParams.set("token", token);
  return url.toString();
}

/**
 * Runs the official QR login in the DSH host process. The login page is served
 * by the bundle's Web route; the manager owns QR state, the optional phone PIN,
 * account persistence, and monitor startup after a successful scan.
 */
export class LoginManager {
  private readonly records = new Map<string, LoginRecord>();
  private active?: LoginRecord;
  private disposed = false;
  private readonly lifetime = new AbortController();
  private readonly loopPromises = new Set<Promise<void>>();

  constructor(private readonly options: LoginManagerOptions) {}

  async startLogin(accountId?: string): Promise<LoginStartResult> {
    if (this.disposed) {
      return { ok: false, message: "微信桥接插件正在卸载。", alreadyRunning: false };
    }
    if (this.active && !this.active.finished) {
      return {
        ok: true,
        alreadyRunning: true,
        message: "已有正在进行的微信登录，请继续扫描当前二维码。",
        ...(this.pageUrl(this.active) ? { url: this.pageUrl(this.active) } : {}),
      };
    }
    const baseUrl = this.options.pageBaseUrl();
    if (!baseUrl) {
      return {
        ok: false,
        alreadyRunning: false,
        message: "当前 DSH 没有 Web 服务，无法显示登录二维码。请改用项目自带的命令行登录工具。",
      };
    }

    this.prune();
    const requestedAccount = accountId?.trim() || undefined;
    const sessionKey = requestedAccount ?? randomUUID();
    const saved = loadWeixinAccount(sessionKey);
    const start = await startWeixinLoginWithQr({
      accountId: requestedAccount,
      apiBaseUrl: saved?.baseUrl?.trim() || DEFAULT_BASE_URL,
      botType: DEFAULT_ILINK_BOT_TYPE,
      verifyPin: false,
      io: { write: () => {} },
    });
    if (!start.qrcodeUrl) {
      const message = safeUserMessage(start.message) || "未能获取微信登录二维码。";
      return { ok: false, alreadyRunning: false, message };
    }

    const record: LoginRecord = {
      token: randomBytes(24).toString("base64url"),
      sessionKey: start.sessionKey,
      qrUrl: start.qrcodeUrl,
      startedAt: Date.now(),
      finished: false,
      message: start.message,
    };
    this.records.set(record.token, record);
    this.active = record;
    const url = withLoginToken(baseUrl, record.token);
    this.options.log.info("WeChat QR login started");
    const loop = this.waitForResult(record)
      .catch((error) => {
        record.finished = true;
        record.success = false;
        record.userMessage = "登录流程异常结束，请重新发起。";
        this.options.log.error(`WeChat login failed: ${String(error)}`);
      })
      .finally(() => {
        this.loopPromises.delete(loop);
        if (this.active === record) this.active = undefined;
      });
    this.loopPromises.add(loop);
    return {
      ok: true,
      alreadyRunning: false,
      message: "请打开登录页并用微信扫码。",
      url,
    };
  }

  view(token: string): LoginView | undefined {
    const record = this.records.get(token);
    if (!record) return undefined;
    const live = record.finished ? undefined : getWeixinLoginState(record.sessionKey);
    const status = record.finished
      ? record.success
        ? "connected"
        : "failed"
      : (live?.status ?? "wait");
    const qrUrl = live?.qrcodeUrl ?? record.qrUrl;
    const needsVerifyCode =
      !record.finished && Boolean(status.includes("need_verifycode"));
    return {
      status,
      statusText: record.finished
        ? record.success
          ? "微信已连接"
          : (record.userMessage ?? "登录未完成")
        : (STATUS_TEXT[status] ?? "等待扫码…"),
      ...(qrUrl && !record.finished ? { qrUrl } : {}),
      finished: record.finished,
      ...(record.success === undefined ? {} : { success: record.success }),
      ...(record.accountId ? { accountId: record.accountId } : {}),
      message: record.finished
        ? record.success
          ? "微信 Clawbot 已连接到 DSH。你可以在微信里给机器人发消息了。"
          : "请回到 DSH 对话，再次让助手发起登录。"
        : "",
      needsVerifyCode,
      canRefresh: !record.finished,
      expiresAt: Date.now() + this.options.config.loginTimeoutMs,
    };
  }

  async qrSvg(view: LoginView): Promise<string | undefined> {
    if (!view.qrUrl) return undefined;
    return QRCode.toString(view.qrUrl, {
      type: "svg",
      margin: 1,
      width: 280,
      errorCorrectionLevel: "M",
    });
  }

  submitVerifyCode(token: string, code: string): boolean {
    const record = this.records.get(token);
    if (!record || record.finished) return false;
    const clean = code.trim();
    if (!/^\d{4,8}$/.test(clean)) return false;
    const waiter = record.waiter;
    if (waiter) {
      clearTimeout(waiter.timer);
      record.waiter = undefined;
      waiter.resolve(clean);
    } else {
      record.pendingCode = clean;
    }
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.lifetime.abort();
    for (const record of this.records.values()) {
      if (record.waiter) {
        clearTimeout(record.waiter.timer);
        record.waiter.reject(new Error("微信登录已取消"));
        record.waiter = undefined;
      }
    }
    // Login loops exit at their next abort check. Do not block profile reload
    // on a cross-network request that is already in flight.
    void Promise.allSettled([...this.loopPromises]);
  }

  private pageUrl(record: LoginRecord): string | undefined {
    const base = this.options.pageBaseUrl();
    return base ? withLoginToken(base, record.token) : undefined;
  }

  private async waitForResult(record: LoginRecord): Promise<void> {
    const result = await waitForWeixinLogin({
      sessionKey: record.sessionKey,
      apiBaseUrl: loadWeixinAccount(record.sessionKey)?.baseUrl?.trim() || DEFAULT_BASE_URL,
      botType: DEFAULT_ILINK_BOT_TYPE,
      timeoutMs: this.options.config.loginTimeoutMs,
      signal: this.lifetime.signal,
      io: {
        write: () => {},
        readVerifyCode: () => this.readVerifyCode(record),
      },
    });
    if (this.lifetime.signal.aborted) return;
    record.finished = true;
    if (!result.connected) {
      record.success = false;
      record.userMessage = safeUserMessage(result.message) || "登录未完成。";
      this.options.log.warn(
        `WeChat login did not complete: ${safeUserMessage(result.message)}`,
      );
      return;
    }
    if (!result.accountId || !result.botToken) {
      record.success = false;
      record.userMessage = "微信登录响应缺少账号或凭证，请重新发起。";
      this.options.log.error("WeChat login succeeded without accountId or botToken");
      return;
    }
    const accountId = normalizeAccountId(result.accountId);
    try {
      saveWeixinAccount(accountId, {
        token: result.botToken,
        baseUrl: result.baseUrl,
        userId: result.userId,
      });
      registerWeixinAccountId(accountId);
      if (result.userId) {
        clearStaleAccountsForUserId(
          accountId,
          result.userId,
          clearContextTokensForAccount,
        );
      }
      record.success = true;
      record.accountId = accountId;
      this.options.log.info(`WeChat account ${accountId} linked`);
      try {
        await this.options.onConnected(accountId);
      } catch (error) {
        this.options.log.error(
          `account ${accountId} was saved but its monitor failed to start: ${String(error)}`,
        );
      }
    } catch (error) {
      record.success = false;
      record.userMessage = "微信已确认，但保存登录凭证失败。请查看 DSH 日志。";
      this.options.log.error(`failed to persist WeChat account: ${String(error)}`);
    }
  }

  private readVerifyCode(record: LoginRecord): Promise<string> {
    if (record.pendingCode) {
      const code = record.pendingCode;
      record.pendingCode = undefined;
      return Promise.resolve(code);
    }
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (record.waiter) {
          record.waiter = undefined;
          reject(new Error("等待手机验证码超时"));
        }
      }, 120_000);
      record.waiter = { resolve, reject, timer };
    });
  }

  private prune(): void {
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const [token, record] of this.records) {
      if (record.finished && record.startedAt < cutoff) this.records.delete(token);
    }
  }
}
