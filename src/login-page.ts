import type { LoginView } from "./login-types.js";

function escapeHtml(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const STYLE = `
:root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f5f5f5; color: #1f2328; }
main { width: min(92vw, 460px); background: #fff; border: 1px solid #e5e7eb; border-radius: 16px; padding: 28px; box-shadow: 0 12px 32px rgba(0,0,0,.08); }
h1 { font-size: 22px; margin: 0 0 8px; }
p { line-height: 1.6; margin: 10px 0; }
.muted { color: #6b7280; font-size: 14px; }
.qr { width: 280px; height: 280px; margin: 20px auto; display: grid; place-items: center; background: #fff; }
.qr svg { width: 100%; height: 100%; }
.ok { color: #15803d; font-weight: 600; }
.fail { color: #b91c1c; font-weight: 600; }
form { display: grid; gap: 12px; margin-top: 18px; }
input { font: inherit; padding: 10px 12px; border: 1px solid #d1d5db; border-radius: 8px; }
button { font: inherit; padding: 10px 14px; border: 0; border-radius: 8px; background: #111827; color: #fff; cursor: pointer; }
button:hover { opacity: .9; }
code { background: #f3f4f6; border-radius: 5px; padding: 1px 5px; }
a { color: #2563eb; }
@media (prefers-color-scheme: dark) {
  body { background: #0b0d10; color: #e5e7eb; }
  main { background: #15181d; border-color: #2a2f37; box-shadow: none; }
  .muted { color: #9ca3af; }
  input { background: #0f1216; color: #e5e7eb; border-color: #3a404a; }
  button { background: #e5e7eb; color: #111827; }
  code { background: #222730; }
}
`;

/**
 * Render the authenticated DSH-hosted login page. All user-controlled strings
 * are escaped and no external resources are loaded. Automatic refresh is
 * disabled while a PIN form is visible so typing is not interrupted.
 */
export function renderLoginPage(view: LoginView, token: string): string {
  const refresh = view.finished || view.needsVerifyCode ? "" :
    `<meta http-equiv="refresh" content="2">`;
  const statusClass = view.finished
    ? view.success
      ? "ok"
      : "fail"
    : "muted";

  let body = `<h1>连接微信到 DSH</h1>
<p class="${statusClass}">${escapeHtml(view.statusText)}</p>`;

  if (view.finished) {
    if (view.success) {
      body += `<p>${escapeHtml(view.message)}</p>
<p class="muted">你可以关闭此页面，或在 DSH 对话中使用 <code>weixin_status</code> 查看连接状态。</p>
<p><a href="/">返回 DSH</a></p>`;
    } else {
      body += `<p>${escapeHtml(view.message)}</p>
<p class="muted">请回到 DSH 对话，再次让助手发起登录。</p>
<p><a href="/">返回 DSH</a></p>`;
    }
  } else if (view.needsVerifyCode) {
    body += `<p>请输入手机微信中显示的数字验证码。</p>
<form method="post" action="/weixin/login">
  <input type="hidden" name="token" value="${escapeHtml(token)}">
  <input name="verifyCode" inputmode="numeric" autocomplete="one-time-code" required placeholder="数字验证码" aria-label="数字验证码">
  <button type="submit">提交验证码</button>
</form>`;
  } else if (view.qrSvg) {
    body += `<div class="qr" role="img" aria-label="微信登录二维码">${view.qrSvg}</div>
<p>使用微信扫描二维码，并在手机上确认连接。</p>`;
    if (view.message) body += `<p class="muted">${escapeHtml(view.message)}</p>`;
  } else {
    body += `<p class="muted">${escapeHtml(view.message || "正在准备二维码…")}</p>`;
  }

  if (!view.finished) {
    body += `<p class="muted">二维码约 8 分钟内有效。页面会自动刷新。</p>`;
  }

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
${refresh}
<title>连接微信到 DSH</title>
<style>${STYLE}</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

export function renderLoginErrorPage(message: string): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>连接微信到 DSH</title><style>${STYLE}</style></head>
<body><main><h1>连接微信到 DSH</h1><p class="fail">${escapeHtml(message)}</p>
<p class="muted">请在 DSH 对话中让助手重新发起微信登录。</p>
<p><a href="/">返回 DSH</a></p></main></body></html>`;
}
