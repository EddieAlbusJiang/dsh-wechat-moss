/** Presentation model rendered by the DSH-hosted WeChat login page. */
export interface LoginView {
  status: string;
  statusText: string;
  qrSvg?: string;
  qrUrl?: string;
  finished: boolean;
  success?: boolean;
  accountId?: string;
  message: string;
  needsVerifyCode: boolean;
  canRefresh: boolean;
  expiresAt: number;
}

/** Public metadata returned by the `weixin_login` tool. */
export interface LoginStartResult {
  ok: boolean;
  message: string;
  url?: string;
  alreadyRunning: boolean;
}
