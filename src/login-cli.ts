#!/usr/bin/env node
/**
 * Standalone QR login helper. It writes the same account files the DSH plugin
 * reads, so it is useful for the first setup or when no DSH Web server is up.
 */
import fs from "node:fs/promises";
import path from "node:path";

import QRCode from "qrcode";

import { normalizeAccountId } from "./shims/account-id.js";
import { resolveStateDir } from "./vendor/openclaw-weixin/src/storage/state-dir.js";
import {
  DEFAULT_BASE_URL,
  clearStaleAccountsForUserId,
  loadWeixinAccount,
  registerWeixinAccountId,
  saveWeixinAccount,
} from "./vendor/openclaw-weixin/src/auth/accounts.js";
import {
  DEFAULT_ILINK_BOT_TYPE,
  startWeixinLoginWithQr,
  waitForWeixinLogin,
} from "./vendor/openclaw-weixin/src/auth/login-qr.js";
import { clearContextTokensForAccount } from "./vendor/openclaw-weixin/src/messaging/inbound.js";

function argumentValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function waitForPinFile(filePath: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = (await fs.readFile(filePath, "utf8")).trim();
      if (content) {
        await fs.rm(filePath, { force: true });
        return content;
      }
    } catch {
      // Continue waiting for the operator to write the PIN.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`等待验证码超时：未在 ${filePath} 找到手机验证码`);
}

async function main(): Promise<void> {
  const requestedAccount = argumentValue("--account-id")?.trim();
  const stateDir = resolveStateDir();
  await fs.mkdir(stateDir, { recursive: true });
  const qrPath = argumentValue("--out")
    ? path.resolve(argumentValue("--out")!)
    : path.join(stateDir, "login-qr.png");
  const pinPath = path.join(stateDir, "login-pin.txt");
  const timeoutMs = Number(argumentValue("--timeout-ms")) || 8 * 60 * 1000;
  const saved = loadWeixinAccount(requestedAccount ?? "");

  const start = await startWeixinLoginWithQr({
    accountId: requestedAccount,
    apiBaseUrl: saved?.baseUrl?.trim() || DEFAULT_BASE_URL,
    botType: DEFAULT_ILINK_BOT_TYPE,
    verifyPin: false,
    io: { write: () => {} },
  });
  if (!start.qrcodeUrl) {
    throw new Error(start.message || "未能获取微信登录二维码");
  }

  const png = await QRCode.toBuffer(start.qrcodeUrl, {
    type: "png",
    width: 320,
    margin: 2,
    errorCorrectionLevel: "M",
  });
  await fs.mkdir(path.dirname(qrPath), { recursive: true });
  await fs.writeFile(qrPath, png, { mode: 0o600 });
  console.log(`QR_IMAGE=${qrPath}`);
  console.log(`QR_URL=${start.qrcodeUrl}`);
  console.log("请使用微信扫描二维码，并在手机上确认。");

  const result = await waitForWeixinLogin({
    sessionKey: start.sessionKey,
    apiBaseUrl: saved?.baseUrl?.trim() || DEFAULT_BASE_URL,
    botType: DEFAULT_ILINK_BOT_TYPE,
    timeoutMs,
    io: {
      write: () => {},
      async readVerifyCode() {
        console.log(`PIN_REQUIRED=1`);
        console.log(`PIN_FILE=${pinPath}`);
        console.log("本次登录需要手机验证码，请把验证码写入 PIN_FILE。");
        return waitForPinFile(pinPath, 120_000);
      },
    },
  });

  if (!result.connected) {
    throw new Error(result.message || "微信登录未完成");
  }
  if (!result.accountId || !result.botToken) {
    throw new Error("微信登录响应缺少账号或凭证");
  }
  const accountId = normalizeAccountId(result.accountId);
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
  await fs.rm(qrPath, { force: true });
  console.log(`CONNECTED account=${accountId}`);
  console.log(`STATE_DIR=${stateDir}`);
}

main().catch((error) => {
  console.error(`dsh-weixin login: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
