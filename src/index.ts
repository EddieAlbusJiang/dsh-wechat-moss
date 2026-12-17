/**
 * DSH Host bundle: connects the running DSH to WeChat Clawbot through the
 * upstream Tencent/OpenClaw Weixin transport, while each conversation is
 * driven by a persistent DSH Agent instead of OpenClaw's agent runtime.
 */
import path from "node:path";

import { AgentBridge } from "./agent-bridge.js";
import { AccountManager } from "./account-manager.js";
import { resolveConfig } from "./config.js";
import { makeLogger } from "./log.js";
import { renderLoginErrorPage, renderLoginPage } from "./login-page.js";
import { LoginManager } from "./login-manager.js";
import { resolveStateDir } from "./vendor/openclaw-weixin/src/storage/state-dir.js";

export const name = "dsh-wechat-moss";

// The Host services this plugin cannot operate without. Everything else
// (agent presets, permissions, approval, web server, attachments) is optional
// so the bundle can also run in a minimal profile.
export const inject = ["agents", "tools"];

type AnyContext = any;

function pageBaseUrl(ctx: AnyContext): string | undefined {
  try {
    const advertised = ctx.get("webApp")?.getAdvertisedUrl?.();
    if (typeof advertised === "string" && advertised.trim()) return advertised.trim();
    const origin = ctx.get("webServer")?.getOrigin?.();
    if (typeof origin === "string" && origin.trim()) return origin.trim();
  } catch {
    // The web server may still be binding when the plugin activates.
  }
  return undefined;
}

async function readFormBody(req: any, limit = 8192): Promise<string> {
  let data = "";
  for await (const chunk of req) {
    data += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    if (data.length > limit) throw new Error("request body too large");
  }
  return data;
}

function loginRoute(login: LoginManager) {
  return {
    kind: "exact" as const,
    path: "/weixin/login",
    auth: "required" as const,
    async handler(req: any, res: any): Promise<void> {
      const url = new URL(req.url || "/weixin/login", "http://dsh.local");
      const token = url.searchParams.get("token")?.trim() ?? "";
      const headers: Record<string, string> = {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
      };

      if (!token) {
        res.writeHead(400, headers);
        res.end(renderLoginErrorPage("没有可用的登录会话。请在 DSH 对话中让助手开始微信登录。"));
        return;
      }

      if (req.method === "POST") {
        let code = "";
        let formToken = "";
        try {
          const body = await readFormBody(req);
          const form = new URLSearchParams(body);
          code = form.get("verifyCode") ?? "";
          formToken = form.get("token") ?? "";
        } catch {
          res.writeHead(400, headers);
          res.end(renderLoginErrorPage("验证码请求无法解析。"));
          return;
        }
        const ok = formToken === token && login.submitVerifyCode(token, code);
        const back = new URL(req.url || "/weixin/login", "http://dsh.local");
        if (!ok) back.searchParams.set("error", "code");
        else back.searchParams.delete("error");
        res.writeHead(303, {
          ...headers,
          "Content-Type": "text/plain; charset=utf-8",
          Location: `${back.pathname}${back.search}`,
        });
        res.end();
        return;
      }

      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { ...headers, Allow: "GET, POST" });
        res.end();
        return;
      }

      const view = login.view(token);
      if (!view) {
        res.writeHead(404, headers);
        res.end(renderLoginErrorPage("登录会话不存在或已过期。请在 DSH 对话中重新发起。"));
        return;
      }
      if (url.searchParams.get("error") === "code" && view.needsVerifyCode) {
        view.statusText = "验证码格式不正确，请输入手机微信上显示的数字。";
      }
      const qrSvg = await login.qrSvg(view);
      if (qrSvg) view.qrSvg = qrSvg;
      const html = renderLoginPage(view, token);
      res.writeHead(200, headers);
      res.end(req.method === "HEAD" ? undefined : html);
    },
  };
}

/**
 * Plugin entry. The upstream transport is started asynchronously; activation
 * itself only wires tools, routes, and lifecycle cleanup.
 */
export function apply(ctx: AnyContext, rawConfig: unknown): void {
  const config = resolveConfig(rawConfig);
  const stateDir = process.env.DSH_WEIXIN_STATE_DIR?.trim() || resolveStateDir();
  const log = makeLogger(ctx.logger, path.join(stateDir, "logs", "bridge.log"));
  log.info(
    `WeChat bridge config: workingDirectory=${config.workingDirectory ?? "(DSH default)"}, ` +
      `fileUploadRoots=${config.fileUploadRoots.join(", ") || "(working directory only)"}, ` +
      `auditDirectory=${config.auditDirectory ?? "(disabled)"}, ` +
      `powerManagement=${config.powerManagement.join(", ") || "(disabled)"}, ` +
      `agentTeam=${config.agentTeam}, ` +
      `initPromptFile=${config.initPromptFile ?? "(disabled)"}, ` +
      `reasoningEffort=${config.reasoningEffort ?? "off"}, ` +
      `model=${config.botModel ? `${config.botModel.provider}/${config.botModel.model}` : config.followDefaultModel ? "follow DSH default" : "session model"}`,
  );
  const bridge = new AgentBridge(ctx, config, log, stateDir);
  const accounts = new AccountManager(ctx, config, bridge, log, stateDir);
  const login = new LoginManager({
    config,
    log,
    pageBaseUrl: () => pageBaseUrl(ctx),
    onConnected: async (accountId) => {
      await accounts.start(accountId);
    },
  });

  ctx.effect(() => {
    const disposeLoginTool = ctx.tools.register({
      name: "weixin_login",
      host: "independent",
      description:
        "Start the official WeChat Clawbot QR login from this DSH Web instance. " +
        "Call when the user asks to connect, log in, pair, or reconnect WeChat. " +
        "Returns a link to the local login page where the user scans the QR code. " +
        "If a login is already running, returns that page again. " +
        "The user must open the link and scan it with WeChat; do not retry in a loop.",
      parameters: {
        type: "object",
        properties: {
          accountId: {
            type: "string",
            description:
              "Optional existing normalized bot account id to re-login; omit for the first or an additional account.",
          },
        },
        additionalProperties: false,
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            ok: { type: "boolean" },
            alreadyRunning: { type: "boolean" },
            message: { type: "string" },
            url: { type: "string" },
          },
          required: ["ok", "alreadyRunning", "message"],
        },
        render(_args: unknown, value: any) {
          return [
            {
              type: "text",
              text:
                value.message +
                (value.url ? `\n\n登录页链接：${value.url}` : ""),
            },
          ];
        },
      },
      async execute(args: any) {
        const accountId =
          typeof args?.accountId === "string" ? args.accountId : undefined;
        try {
          return await login.startLogin(accountId);
        } catch (error) {
          log.error(`WeChat login start failed: ${String(error)}`);
          return {
            ok: false,
            alreadyRunning: false,
            message: "无法获取微信登录二维码，请查看 DSH 日志后重试。",
          };
        }
      },
    });
    return () => {
      if (typeof disposeLoginTool === "function") disposeLoginTool();
    };
  });

  ctx.effect(() => {
    const disposeStatusTool = ctx.tools.register({
      name: "weixin_status",
      host: "independent",
      description:
        "Show linked WeChat Clawbot accounts and whether each message bridge is running. " +
        "Use when the user asks whether WeChat is connected or why messages are not arriving.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: true,
          properties: {
            message: { type: "string" },
          },
          required: ["message"],
        },
        render(_args: unknown, value: any) {
          return [{ type: "text", text: String(value.message ?? "No WeChat status.") }];
        },
      },
      async execute() {
        const statuses = accounts.status();
        if (statuses.length === 0) {
          return {
            message:
              "No WeChat Clawbot account is linked. Ask DSH to log in with weixin_login.",
            accounts: [],
          };
        }
        const lines = statuses.map((account) => {
          const state = account.running
            ? "running"
            : account.configured
              ? "stopped"
              : "not configured";
          const error = account.lastError
            ? ` — ${String(account.lastError).slice(0, 240)}`
            : "";
          return `${account.accountId}: ${state}${error}`;
        });
        return {
          message: `WeChat accounts:\n${lines.join("\n")}`,
          accounts: statuses,
        };
      },
    });
    return () => {
      if (typeof disposeStatusTool === "function") disposeStatusTool();
    };
  });

  ctx.inject(["webServer"], (webCtx: AnyContext) => {
    webCtx.effect(() => webCtx.webServer.register(loginRoute(login)));
  });

  ctx.inject(["workspaceRegistry"], (workspaceCtx: AnyContext) => {
    workspaceCtx.effect(() => {
      void bridge.organizeWorkspaces().catch((error) => {
        log.warn(`could not organize WeChat workspaces: ${String(error)}`);
      });
    });
  });

  ctx.effect(() => {
    void bridge.prepareAuditDirectory().catch((error) => {
      log.warn(`could not prepare audit directory: ${String(error)}`);
    });
    const recoveryTimer = setInterval(() => {
      void accounts.ensureRunning().catch((error) => {
        log.error(`failed to recover WeChat accounts: ${String(error)}`);
      });
    }, 30_000);
    recoveryTimer.unref?.();
    void accounts.startAll().catch((error) => {
      log.error(`failed to start WeChat accounts: ${String(error)}`);
    });
    return async () => {
      clearInterval(recoveryTimer);
      login.dispose();
      const stopAccounts = accounts.dispose();
      const disposeAgents = bridge.dispose();
      await Promise.allSettled([stopAccounts, disposeAgents]);
      log.info("WeChat bridge stopped");
    };
  });

}
