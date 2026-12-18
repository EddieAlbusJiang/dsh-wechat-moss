# WeChat Clawbot bridge

This bundle connects the running DSH instance to WeChat Clawbot using the WeChat transport from Tencent's `openclaw-weixin` plugin. Messages are handled by persistent DSH Agents, so they use the current DSH model, tools, workspace, and session history.

## Use

1. Ask DSH to connect WeChat, or call the `weixin_login` tool. DSH returns a link to the local `/weixin/login` page.
2. Open the link and scan the QR code with WeChat. If WeChat asks for a phone PIN, enter it on the same page. The login page is served by this DSH Web instance and is protected by the DSH browser login.
3. After the page reports success, send a message to the bot in WeChat. Each WeChat user gets one persistent DSH session. `weixin_status` shows linked accounts and whether their bridge is running.
4. For a first login or a headless setup, run `dsh-weixin-login` (built from `dist/login-cli.js`) with the same `DSH_HOME`. It writes the same credentials and prints a QR image path.

## Behavior

- Only the WeChat user who scanned the login QR is allowed to send messages to the bot.
- Text is passed to the DSH Agent. Images are admitted as DSH image attachments. Other files are listed with their local paths for the Agent to read with its file tools.
- Every visible assistant step output is sent back as its own message set, chunked at 3500 characters per message. Intermediate steps are delivered as soon as the next step starts, and the last step's text is returned as the final reply; steps that produce only reasoning or tool calls send nothing. Tool calls, reasoning, cards, and interactive DSH prompts are not forwarded. The code-generated power confirmation prompt still replaces the final step's text.
- A WeChat Agent has the `weixin_send_file` tool for uploading a local file to the current chat. The file must be a regular file under the bot working directory (or a configured extra upload root), and is sent immediately with a success/failure result. Images, videos, and other attachments use the upstream transport's MIME routing.
- The owner can use `/export [filename]`, `/compact [instruction]`, `/init [instruction]`, `/clear`, and `/help` from WeChat; `/help` lists every command, including the transport's `/echo` and `/toggle-debug`. Every command reply, including the transport's, starts with `■ ` so it is distinguishable from Agent replies. `/export` writes the current session's markdown history under `<working directory>/history` and includes prompts, every assistant step reply (each in its own `### DSH` section, in event order), and file transfer metadata, but no reasoning or file contents. `/compact` exports first, summarizes the conversation, and switches to a new session carrying the summary as hidden context. `/init` and `/clear` switch to a fresh session and leave the old DSH Session record untouched. `/init` reads the Markdown warm-up prompt `initPrompt.md` from the plugin package root on every call (so edits take effect without a reload) and sends it as the first user message; an `/init <instruction>` is appended after it, separated by a blank line. `/clear` never sends the warm-up prompt. When the prompt file is missing or empty, `/init` without an instruction and `/clear` materialize the empty session immediately, while `/init <instruction>` sends its instruction as the first user message.
- The vendored transport also handles two slash commands itself, before the bridge or the Agent sees them: `/echo [text]` replies with the text (when present) plus a channel timing summary (event time, platform-to-plugin delay, plugin processing time), and `/toggle-debug` toggles a per-account debug mode persisted at `$DSH_HOME/weixin/openclaw-weixin/debug-mode.json`, which sends one `⏱ Debug 全链路` timing message after each AI reply. Both are owner-only, always run as their own turn, and never reach the DSH Agent; their replies use the same `■ ` prefix (a documented local change in `VENDORED.md`). Every other `/`-prefixed message is treated as a command as well: the bridge answers unknown or malformed ones with a single-line rejection (`■ 未识别或参数不正确的指令：/xxx`), and they never reach the Agent.
- When DSH exposes `workspaceRegistry`, the plugin keeps WeChat sessions grouped: it creates/reuses a Workspace for the bot working directory (default title from the directory name, e.g. `WeChatBot`), performs a one-time migration of ungrouped `weixin-*` sessions (matching-cwd sessions join the bot Workspace; older sessions join an existing Workspace matching their immutable header cwd), and attaches every newly created WeChat session. Manual moves and post-migration detaches are preserved; membership lives in DSH's workspace registry and survives plugin restarts. Disable with `organizeWorkspace: false`; customize a new Workspace title with `workspaceTitle`.
- The plugin owns the configured `auditDirectory` (for example `D:\WeChatBotAudit`) and creates `<auditDirectory>/dialogHistory`. Every `/export` and `/compact` export is mirrored there with the same collision-safe filename as the workspace history file. The model's write isolation relies on the sandboxed permission preset and approval policy; startup and command replies warn when the audit directory lies inside the workspace or the permission settings could allow broader model writes. An audit sync failure leaves the workspace export in place, is reported by `/export`, and aborts `/compact` before discarding the old conversation.
- When `powerManagement` lists actions (`shutdown`, `reboot`, `hibernate`, `lock`), WeChat Agents gain the `power_management` tool; an empty list registers no such tool. The tool never acts immediately: it registers a memory-only pending request for that Session, and the bridge replaces the turn's final reply with a code-generated confirmation prompt. The prompt and every confirmation result (acknowledgement, cancellation, failure) are prefixed with `■ ` like command replies. Only a following user message that normalizes to `确认`/`yes` runs `shutdown.exe /s|/r /t <seconds>`, `shutdown.exe /h`, or `rundll32.exe user32.dll,LockWorkStation` (hibernate and lock always ignore the delay); `取消`/`no` or any other content cancels the request, and the other content still reaches the Agent. Pending requests expire after five minutes and disappear on reload. Execution is acknowledged first with a 300 ms grace period before the command spawns.
- Every WeChat peer has a deterministic DSH session id. A restart resumes the persisted session lazily on the next message.
- A newly created WeChat Session is renamed through the host Session controller to `MOSS-<date>-<time>` (local time, e.g. `MOSS-2026-12-16-12:30:00`), which also pins it against automatic title generation. Resumed Sessions keep their existing title; a failed rename is logged and never blocks the turn.
- With `agentTeam: true`, every WeChat Agent that the bridge creates or resumes is opted into Agent Teams through the host Team service. The bot Session becomes a Team root: the `subagent`/`subagent_fork` delegation tools and the shared task board become available, and the selection is stored on the Session log, so it survives a reload once accepted. The default is `false`; a missing Team service or a rejected selection is logged and never blocks the turn.
- The default execution policy for WeChat sessions is DSH's `workspace-write` sandbox with the approval policy `never`, because a WeChat chat has no DSH approval UI. The `ask_user_question` and `plugin_manager` tools are denied by default. These defaults can be changed in the bundle row's config.
- Set `botModel` to pin a dedicated model for WeChat turns without changing DSH's default model; when `botModel` is omitted, each WeChat turn follows the live DSH default selection (`followDefaultModel`). If the model accepts images, WeChat images become DSH image attachments; for a text-only model the bridge sends the image's local path with a note instead. A configured `workingDirectory` also moves existing WeChat sessions when their next message arrives.
- Credentials, sync cursors, quote caches, downloaded media, and logs live under `$DSH_HOME/weixin`. Tokens are never written to the plugin row or shown by the tools.

## Configuration

| Field | Default | Meaning |
| --- | --- | --- |
| `agentPreset` | DSH default | Agent preset for new WeChat sessions. |
| `workingDirectory` | DSH default workspace | Directory used by WeChat sessions. |
| `botModel` | unset | Dedicated model for WeChat turns: `{ provider, model }`. It overrides the DSH default selection. |
| `reasoningEffort` | `low` | Requested reasoning effort. It is applied only when the selected model advertises that exact effort; otherwise it is ignored and the model default is used. `null` leaves the effort unset. |
| `fileUploadRoots` | `[]` | Extra directories besides the bot working directory from which `weixin_send_file` may upload. |
| `fileUploadMaxBytes` | `104857600` | Maximum size in bytes of one uploaded file. |
| `permissionPreset` | `workspace-write` | DSH permission preset applied to WeChat sessions. |
| `approvalPolicy` | `never` | `ask` or `never`; `ask` can hang a chat if no one answers the DSH prompt. |
| `toolsDeny` | `["ask_user_question", "plugin_manager"]` | Tool names denied to WeChat sessions. |
| `agentTeam` | `false` | Enable Agent Teams for WeChat sessions: the bot becomes a Team root, can delegate through the `subagent` tools, and uses the shared task board. |
| `initPromptFile` | `initPrompt.md` | Markdown file sent as the first message of `/init`; relative paths resolve from the plugin package root; `null` or an empty string disables the warm-up. |
| `followDefaultModel` | `true` | Follow DSH's live default model selection for each WeChat turn. |
| `errorNotices` | `true` | Send a short failure notice to WeChat when a turn fails. |
| `replyProgressMessages` | `true` | Accepted for compatibility with the upstream transport; progress is not currently streamed. |
| `loginTimeoutMs` | `480000` | How long to wait for a QR scan. |

## Limitations

- Direct (one-to-one) chats only. Group chats are not routed.
- Outbound files must be uploaded explicitly through `weixin_send_file`; DSH products are not forwarded automatically. WeChat and the Clawbot service may reject oversized or unsupported files.
- No token-level streaming; multi-step outputs are delivered one message per visible step as the turn progresses. A long agent turn still blocks later messages from that account until it finishes.
- The phone PIN form is supported on the DSH login page. The CLI prints `PIN_REQUIRED` and reads the PIN from a file when needed.
- The bridge uses DSH and OpenClaw internals that may change; this version targets DSH `0.3.0-rc.2` and `openclaw-weixin` `3.0.0-beta-1`.

## Attribution

The WeChat login, HTTP API, message switching, media, quote, and recovery code under `src/vendor/openclaw-weixin` is derived from Tencent's `openclaw-weixin` MIT project. See the preserved `LICENSE` and `README.zh_CN.md` in that directory.
