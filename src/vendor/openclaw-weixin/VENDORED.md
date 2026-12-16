# Vendored source

This directory contains the WeChat transport portions of
[`Tencent/openclaw-weixin`](https://github.com/Tencent/openclaw-weixin)
version `3.0.0-beta-1`, copied from a local checkout of that repository.

The following local modifications are intentional and documented:

- `src/storage/state-dir.ts` stores state under `$DSH_HOME/weixin` (or
  `$DSH_WEIXIN_STATE_DIR`) instead of `~/.openclaw`.
- `src/auth/login-qr.ts` accepts an injectable `readVerifyCode` callback, an
  abort signal, and exposes the current QR login state.
- `src/messaging/error-notice.ts` disables OpenClaw's durable-delivery queue
  recovery, which does not exist in a DSH profile. Direct error notices still
  use the upstream sending path.
- `src/messaging/slash-commands.ts` prefixes every slash-command reply with
  `■ `, so command output is visually distinct from Agent replies. The marker
  matches the one the bridge uses for its own commands.
- `src/storage/inbound-journal.ts` skips directory fsync on Windows, where Node
  returns EPERM; the file itself is still fsynced before the atomic rename.
- Every TypeScript source starts with `// @ts-nocheck`. The upstream sources
  were typechecked against OpenClaw's real SDK packages; this project compiles
  them with esbuild against local structural shims and typechecks the bridge
  code separately.

All other files are unchanged upstream sources. Tests were not copied.
See `LICENSE` and `README.zh_CN.md` in this directory for upstream terms and
documentation.
