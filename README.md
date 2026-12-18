# dsh-wechat-moss

将正在运行的 DeepSeek Harness（DSH）接入微信 Clawbot。微信侧复用腾讯 `openclaw-weixin` 的官方传输与登录流程，每条私聊由 DSH 中的一个持久 Agent 会话处理。

## 架构

```text
微信 Clawbot
   │  getUpdates 长轮询 / sendMessage
   ▼
[ vendored openclaw-weixin 传输层 ]
   │  ChannelRuntime 适配层
   ▼
[ DSH Host 插件 dsh-wechat-moss ]
    ├─ 每个微信用户一个持久 DSH Session
    ├─ 默认模型 / Agent preset / 权限策略
    ├─ 文本、图片附件
    └─ weixin_login、weixin_status、/weixin/login 登录页
```

不安装 OpenClaw，也不另起 DSH 进程：把 `openclaw-weixin` 的登录、轮询、媒体与引用处理代码打进 DSH Host bundle，用适配层替换 OpenClaw 的 Agent 分发，直接调用当前 DSH 的 Agent 服务。微信会话因此与 DSH 共用模型凭证、工具和 Session 持久化。

## 能力

- 微信扫码登录；凭证保存在 `$DSH_HOME/weixin/openclaw-weixin/accounts`。
- 每个微信用户对应一个稳定 DSH Session，重启后下一条消息恢复历史；只处理扫码绑定者本人（`ilink_user_id`）的消息。
- 新建的微信会话自动命名为 `MOSS-<日期时间>`（如 `MOSS-2026-12-16-12:30:00`），恢复的旧会话保留原标题。
- 文本交给 DSH Agent；图片在模型支持多模态时作为图片附件传入，否则给出本机路径；其他文件给出本机路径。
- `botModel` 可固定微信使用的模型，未设置时跟随 DSH 当前默认模型；每一步的助手输出分别按 3500 字符分块发回，一轮内多步输出会逐条发送。
- 可选 `agentTeam`：开启后微信 Agent 进入 Agent Teams 模式，可挂子代理协作，默认关闭。
- 微信会话内提供 `weixin_send_file` 工具，可上传工作目录内的本地文件。
- Bot 指令 `/export`、`/compact`、`/init`、`/clear`、`/help`；通道层另内置 `/echo`、`/toggle-debug`（见「Bot 指令」）。
- `/init` 会读取包根目录的 `initPrompt.md` 作为新会话的预热提示词；修改文件后下次 `/init` 即生效，`/clear` 不发送初始提示词。
- DSH 内提供 `weixin_login`、`weixin_status` 工具和受登录保护的 `/weixin/login` 页面；另有独立 CLI `dsh-weixin-login`。

## 安装

### 1. 构建

```powershell
cd D:\Projects\dsh-wechat-moss
npm install
npm run build
```

### 2. 安装到当前 DSH profile

在 DSH Web 的 **Plugins** 页面 **Add plugin** 添加本目录绝对路径（例如 `D:\Projects\dsh-wechat-moss`）；也可用 `plugin_manager` 的 `install_bundle` 传该路径。安装后包名与插件行 id 均为 `dsh-wechat-moss`（管理器条目 `include:dsh-wechat-moss`）。

运行时数据位置不变（状态目录 `$DSH_HOME/weixin`、会话 ID 前缀 `weixin-`），改 id 不影响已登录账号、历史会话和审计文件。

> 本项目只调用 DSH 公开的 Host 服务，但传输层与 DSH 内部 API 的兼容范围绑定在包清单的 `engines.dsh` 上。当前验证版本为 DSH `0.3.0-rc.2`。

## 登录微信

### 方式 A：在 DSH 对话里发起（推荐）

对助手说“连接微信”或“登录微信”，助手调用 `weixin_login` 并返回 `/weixin/login` 链接。打开链接扫码确认；若微信要求数字验证码，在页面上填写。登录成功后即可在微信里给机器人发消息，`weixin_status` 查看账号与监听状态。

### 方式 B：命令行登录

适合首次配置、DSH Web 未启动或需要重新登录时：

```powershell
$env:DSH_HOME = "C:\Users\<you>\.dsh"   # 与运行 DSH 使用的 HOME 保持一致
npm run login                            # 等价于 node dist/login-cli.js
```

CLI 依次输出：

1. `QR_IMAGE=<绝对路径>`（PNG 二维码）和 `QR_URL=...`；
2. 等待扫码；需要验证码时输出 `PIN_REQUIRED=1`、`PIN_FILE=<路径>`，将验证码写入该文件；
3. 成功后输出 `CONNECTED account=...`。

项目内也可用 `npx dsh-weixin-login`（需 npm link 或全局安装）。

若 DSH 插件已在运行，CLI 新保存的账号不会被自动发现，重启 DSH 或重载插件即可；用 `weixin_login` 登录则会自动启动监听。

## 配置

在 profile patch 中覆盖插件行配置，例如：

```yaml
- id: dsh-wechat-moss
  config:
    agentPreset: standard
    workingDirectory: 'D:\WeChatBot'
    botModel:
      provider: deepseek
      model: deepseek-flash
    reasoningEffort: low
    organizeWorkspace: true
    workspaceTitle: WeChatBot
    auditDirectory: 'D:\WeChatBotAudit'
    powerManagement:
      - shutdown
      - reboot
      - hibernate
      - lock
    fileUploadRoots:
      - 'D:\Projects'
      - 'D:\Documents'
    permissionPreset: workspace-write
    approvalPolicy: never
    toolsDeny: [ask_user_question, plugin_manager]
    agentTeam: false
    errorNotices: true
    initPromptFile: initPrompt.md
```

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `agentPreset` | DSH 默认 | 新建微信 Session 的 Agent preset |
| `workingDirectory` | DSH 默认工作区 | 微信 Agent 的 cwd |
| `botModel` | 未设置（跟随 DSH 默认模型） | 微信专用模型 `provider`/`model`，与 DSH 全局默认互不影响 |
| `reasoningEffort` | `low` | 思考强度；仅当模型支持该档位时生效，否则沿用模型默认值，`null` 关闭显式设置 |
| `organizeWorkspace` | `true` | 为机器人工作目录创建/复用 DSH 工作区并归属微信会话 |
| `workspaceTitle` | 工作目录最后一段（如 `WeChatBot`） | 新建工作区的显示标题；已存在时复用原标题 |
| `auditDirectory` | 未设置（不同步） | 审计目录，导出同步到 `<auditDirectory>/dialogHistory`；相对路径按工作目录解析，目录由插件创建 |
| `powerManagement` | `[]`（禁用） | 允许的电源动作 `shutdown`、`reboot`、`hibernate`、`lock`；为空时不注册 `power_management` 工具 |
| `permissionPreset` | `workspace-write` | 权限 preset，受 DSH sandbox 约束 |
| `approvalPolicy` | `never` | 微信没有 DSH 审批 UI，默认拒绝需审批的操作 |
| `toolsDeny` | `ask_user_question`, `plugin_manager` | 禁止微信 Agent 调用的工具 |
| `agentTeam` | `false` | 允许微信 Agent 开启 Agent Teams（智能体团队协作）：可作为 Team 根会话挂子代理（`subagent`/`subagent_fork`）并使用共享任务板 |
| `initPromptFile` | `initPrompt.md` | `/init` 预热提示词文件；相对路径按插件包根目录解析，`null` 或空字符串关闭预热 |
| `followDefaultModel` | `true` | 未设置 `botModel` 时每个微信轮次跟随 DSH 当前默认模型；`false` 则保留会话创建时的模型 |
| `fileUploadRoots` | `[]` | 除工作目录外额外允许上传的目录；相对路径相对工作目录解析 |
| `fileUploadMaxBytes` | `104857600`（100 MiB） | 单个上传文件的最大字节数 |
| `errorNotices` | `true` | 失败时给微信发简短提示 |
| `replyProgressMessages` | `true` | 兼容上游配置；当前不转发工具进度 |
| `loginTimeoutMs` | `480000` | 二维码等待超时 |

## 工作区归属

插件通过 DSH `workspaceRegistry` 自动整理微信会话：

- 为 `workingDirectory` 创建或复用同名工作区，默认标题取目录名（示例 `WeChatBot`）。
- 启动时一次性迁移未归属的 `weixin-*` 旧会话：cwd 与机器人工作区一致的挂入该工作区，其他归入 cwd 对应的已有工作区；迁移后不再补填。
- 新建微信会话（包括 `/clear`、`/init`、`/compact` 产生的）立即归属。
- 已有归属（含手动移动）不会被抢回；成员关系保存在 DSH workspace registry，插件停用后仍保留。

只影响工作区分组，不改变 cwd、权限、审批或上传规则，也不删除旧会话。`organizeWorkspace: false` 关闭该功能，`workspaceTitle` 自定义标题。

DSH 的 Session header cwd 创建时固定，工作目录变更前创建的旧会话无法改挂新工作区。

## 审计目录

`auditDirectory`（示例 `D:\WeChatBotAudit`）当前用于同步对话导出：

- 启动时创建（或复用）`auditDirectory/dialogHistory`。
- `/export`、`/compact` 除写入工作目录的 `history/<filename>` 外，同步同一份 Markdown 到 `<auditDirectory>/dialogHistory/<filename>`；两处同名，重名时一起追加 `-2`、`-3` 等后缀。
- 不回填已有 `history` 文件，只同步之后的新导出。
- 写入由插件宿主完成，不依赖模型工具。模型不能写入审计目录，依赖 `permissionPreset: workspace-write`、`approvalPolicy: never` 且审计目录在工作区外。
- 若审计目录在工作区内，或权限可能允许模型写到工作区外（如 `danger-full-access`、`approvalPolicy: ask`），插件仍会同步，但在启动日志和导出/压缩回复中警告。
- 同步失败时：`/export` 保留工作目录 history 并报告失败；`/compact` 中止压缩、保留原对话。

## 电源管理

配置 `powerManagement` 后微信 Agent 获得 `power_management` 工具；为空数组时不注册，微信里无法触发电源操作。

```yaml
powerManagement:
  - shutdown
  - reboot
  - hibernate
  - lock
```

| 动作 | 实际命令 | 延时 |
| --- | --- | --- |
| `shutdown` | `shutdown.exe /s /t <秒>` | 支持，`delaySeconds` 默认 0（立即） |
| `reboot` | `shutdown.exe /r /t <秒>` | 支持，`delaySeconds` 默认 0（立即） |
| `hibernate` | `shutdown.exe /h` | 不支持；总是立即执行，传入的延时被忽略并说明 |
| `lock` | `rundll32.exe user32.dll,LockWorkStation` | 不支持；总是立即执行，传入的延时被忽略并说明 |

锁屏不关闭任何程序，解锁后原样继续。不支持睡眠（sleep），也不支持 `shutdown /a` 取消已排期的关机。

### 确认机制

电源操作不会在工具调用时执行，确认由插件代码实现：

1. 模型调用 `power_management` 只登记待确认请求，返回 `confirmation_required`，不执行命令。
2. 本轮结束前，插件用代码生成的提示替换模型最终回复：

   ```text
   【电源操作确认】
   操作：重启（确认后 30 秒执行）
   注意：关机/重启会关闭正在运行的程序，未保存的工作可能丢失。
   请回复“确认”或“yes”执行；回复“取消”或“no”取消。
   本确认 5 分钟内有效；回复其他内容将取消本次请求。
   ```

3. 下一条消息由插件拦截：`确认`/`yes`（忽略大小写与首尾标点、空白）才执行；`取消`/`no` 取消；其他内容取消请求，并继续作为普通消息交给 Agent。
4. 待确认请求只存内存、按 Session 隔离、5 分钟过期，插件重载或 DSH 重启即失效。
5. 确认后先回复“已确认执行”，约 300 ms 后再调用系统命令；执行失败只在微信里报告，不会假装成功。

确认 `shutdown`/`reboot` 后机器停机、机器人离线，下次启动 DSH 插件才恢复监听。

## 上传本地文件

`weixin_send_file` 只注册在微信 Agent 会话中。可直接要求发送已有文件（如“把 D:\WeChatBot\report.pdf 发给我”），或先生成再发送（如“在 D:\WeChatBot 下生成 report.txt，然后发给我”）。

参数：

- `path`：必填，本地文件路径；相对路径按机器人工作目录解析。
- `caption`：可选，随文件发送的说明文字。

限制：

- 必须是工作目录（或 `fileUploadRoots`）内已存在的普通文件，符号链接按真实目标检查。
- 按扩展名自动走图片、视频或普通文件发送；成功返回 `ok: true`，失败返回具体错误。
- 默认单文件上限 100 MiB（`fileUploadMaxBytes` 可调）；微信服务端或 CDN 仍可能拒绝超大或不受支持的文件，传输是否可用取决于微信客户端和 Clawbot 服务。

## Bot 指令

指令仅接受扫码绑定者本人，按行首匹配、不区分大小写。所有以 `/` 开头的消息都按指令处理，不会作为普通对话发送给 DSH Agent。指令回复和插件代码生成的确认提示（如电源操作确认）统一以 `■ ` 开头，下文示例省略该前缀。无法识别或参数不正确的指令只回一行 `未识别或参数不正确的指令：/xxx`，不会发给模型；发送 `/help` 查看全部指令。

### `/export [filename]`

导出当前微信会话为 Markdown：

```text
/export
/export weekly-report
```

- 默认文件名为本地时间（如 `2026-12-15_21-57-53.md`）。
- 写入工作目录的 `history/`（示例 `D:\WeChatBot\history\weekly-report.md`）；配置 `auditDirectory` 时同步到 `<auditDirectory>/dialogHistory/`。
- 重名自动追加 `-2`、`-3`，不覆盖旧文件。
- 记录用户提示词、每一步的 DSH 回复、收到的文件和发送的文件；每步回复单独成节，按发生顺序排列；不含思考过程和文件内容。
- 回复实际写入路径及审计副本路径。

### `/compact [instruction]`

先按默认文件名导出历史，再生成对话摘要，然后丢弃旧对话并开启新对话，摘要作为隐藏上下文注入新会话。

```text
/compact
/compact 保留代码修改细节和待办事项
```

`instruction` 是可选的摘要提示词。仅在摘要成功后切换；导出、审计同步或压缩失败时保留旧对话。

### `/init [instruction]`

丢弃当前对话并开启新对话，同时把包根目录的 `initPrompt.md` 作为新会话的第一条用户消息发送，让机器人在新对话里完成预热并回复。文件在每次 `/init` 时重新读取，修改后无需重载插件。

```text
/init
/init 你是一名严谨的代码审查助手
```

- 带 `instruction` 时，它拼接在 `initPrompt.md` 内容之后（空一行），作为同一条用户消息发送。
- `initPrompt.md` 为空、缺失或无法读取时退回普通重置：带 `instruction` 时发送该提示词，不带时只确认新会话已开启；原因记入日志。
- 默认读取 `initPrompt.md`（插件包根目录，即本仓库根目录）；可用配置 `initPromptFile` 改路径，设为 `null` 关闭预热。`/clear` 不会读取或发送初始提示词。

### `/clear`

立即切换到新的空对话，不接受参数，也不会读取或发送 `initPrompt.md`；旧对话完整保留在 DSH 会话存储中，不会被删除或带入新对话。

```text
/clear
```

### `/help`

列出全部可用指令（含 `/echo`、`/toggle-debug`），不接受参数。

### 通道内置指令：`/echo`、`/toggle-debug`

由 vendored `openclaw-weixin` 通道层在进入 bridge 和 Agent 之前处理，仅限本人，且始终单独成轮、不参与连发合并。

- `/echo [内容]`：原样回显（内容为空时只发耗时统计），随后再发一条通道耗时统计（事件时间、平台→插件延迟、插件处理耗时）。
- `/toggle-debug`：按账号切换 debug 模式并回复开启/关闭状态；开启后每条 AI 回复后额外收到一条 `⏱ Debug 全链路` 耗时消息。状态存 `$DSH_HOME/weixin/openclaw-weixin/debug-mode.json`，重启仍生效。

会话映射保存在 `$DSH_HOME/weixin/bridge/sessions.json`；`/clear`、`/init`、`/compact` 只切换当前会话，旧会话保留在 DSH 会话存储中供审计。

## 安全

- 只处理扫码绑定者本人的消息，其他发送者静默丢弃并记录上游日志。
- 微信 Agent 默认在 `workspace-write` sandbox 运行，需审批的操作直接拒绝，`ask_user_question`、`plugin_manager` 默认禁用。
- `/weixin/login` 继承 DSH Web 登录保护，使用一次性随机 token 关联登录会话；页面不加载外部资源，`Referrer-Policy: no-referrer`。
- 微信 token、bot token、上下文 token 只存在于 `$DSH_HOME/weixin`，账号文件仅当前用户可读；请像保护 DSH 凭证一样保护它。
- 登录二维码等同临时凭证，不要转发；CLI 成功后会删除二维码 PNG。

## 已知限制

- 仅一对一私聊，不支持群聊。
- 出站支持文本和 `weixin_send_file` 主动上传的本地文件；不会自动转发 DSH 内部产物或卡片。
- 不做 token 级流式输出（一轮内每一步的完整输出会按步骤逐条发送）；同一账号消息按顺序处理，长回答仍会阻塞后续消息。
- 手机 PIN 在登录页用表单输入，CLI 通过 PIN 文件非交互输入。
- 依赖 DSH / OpenClaw 内部接口，升级后可能需要更新 vendored 源码与兼容 shim；不保证兼容 `openclaw-weixin` 3.0.0-beta-1 之外的版本。

## 开发与验证

```powershell
npm run typecheck
npm run test
npm run build
```

- 单元测试覆盖 Session ID、消息分块、内容块提取、图片类型识别、配置默认值、登录页渲染、Agent 创建/恢复、权限与审批约束、多步输出逐条发送与导出、微信运行时分发。
- 构建产物：`dist/index.js`（DSH Host bundle）、`dist/login-cli.js`（命令行登录）。
- 方案与调研记录见 `docs/PLAN.md`，行为细节见 `docs/DETAIL.md`。

## 目录结构

```text
src/index.ts                 DSH Host 插件入口、工具与登录页路由
src/agent-bridge.ts          DSH Agent 生命周期、事件收集、入站内容组装
src/init-prompt.ts           `/init` 预热提示词的读取与拼接
src/session-title.ts         新建微信会话的标题生成（MOSS-<日期时间>）
src/account-manager.ts       微信账号长轮询生命周期
src/channel-runtime.ts       OpenClaw ChannelRuntime 兼容层
src/login-manager.ts         QR 登录、PIN、凭证保存、登录页状态
src/login-page.ts            登录页 HTML
src/login-cli.ts             独立扫码登录 CLI
src/shims/                   OpenClaw SDK 兼容 shim
src/vendor/openclaw-weixin/  上游微信传输源码（MIT）
initPrompt.md                `/init` 的预热提示词（可随时编辑）
```

## 许可与出处

`src/vendor/openclaw-weixin` 来自 Tencent 的 `openclaw-weixin` 项目（MIT），保留了原 `LICENSE` 与说明文档。其余桥接代码同样以 MIT 许可发布，见项目根目录 `LICENSE`。
