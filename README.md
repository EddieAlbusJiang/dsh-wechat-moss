# dsh-wechat-moss

将正在运行的 DeepSeek Harness（DSH）接入微信 Clawbot。微信侧复用腾讯 `openclaw-weixin` 的官方渠道传输与登录流程，每条微信私聊由 DSH 中的一个持久 Agent 会话处理。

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

核心思路是不安装 OpenClaw，也不另起一个 DSH 进程：把 `openclaw-weixin` 的微信登录、轮询、媒体和引用处理代码搬进 DSH Host bundle，用一层适配器替换 OpenClaw 的 Agent 分发部分，直接调用当前 DSH 的 Agent 服务。这样微信会话与 DSH 共用模型凭证、工具和 Session 持久化。

## 能力

- 微信扫码登录；凭证保存在 `$DSH_HOME/weixin/openclaw-weixin/accounts`。
- 每个微信用户对应一个稳定的 DSH Session，重启后下一条消息会恢复历史。
- 只接受扫码登录者本人（登录响应中的 `ilink_user_id`）的消息。
- 入站文本进入 DSH Agent；图片作为 DSH 图片附件传入；其他文件给出本机路径。
- 可用独立的 `botModel` 配置项固定微信使用的模型；未设置时跟随 DSH 当前默认模型。模型支持图片时，微信图片作为图片附件传入，仅文本模型则退化为本机路径说明。
- 最终文本回答按 3500 字符分块发回微信。
- 微信会话内提供 `weixin_send_file` 工具，可将工作目录内的本地文件（图片、视频或普通文件）上传并发送给当前微信用户。
- 支持 `/export`、`/compact`、`/init`、`/clear` 四个机器人控制指令，用于导出历史、压缩上下文和重置对话。
- DSH 内提供 `weixin_login` 和 `weixin_status` 工具，以及受 DSH 登录保护的 `/weixin/login` 页面。
- 提供独立命令行登录工具 `dsh-weixin-login`。

## 安装

### 1. 构建

```powershell
cd D:\Projects\dsh-wechat-moss
npm install
npm run build
```

### 2. 安装到当前 DSH profile

在 DSH Web 的 **Plugins** 页面选择 **Add plugin**，添加本目录（绝对路径，例如 `D:\Projects\dsh-wechat-moss`）。

也可以在 DSH 的 `plugin_manager` 工具中使用 `install_bundle`，`target` 传该绝对目录。安装后插件行 id 与包名均为 `dsh-wechat-moss`（插件管理器条目为 `include:dsh-wechat-moss`）。

包名与插件行 id 均为 `dsh-wechat-moss`。运行时数据仍保持原有位置：状态目录 `$DSH_HOME/weixin`、会话 ID 前缀 `weixin-`，因此改 id 不影响已登录账号、历史会话和审计文件。

> 本项目只调用 DSH 公开的 Host 服务；但微信传输层与 DSH 内部 API 的兼容范围绑定在包清单的 `engines.dsh` 上。当前验证版本为 DSH `0.3.0-rc.2`。

## 登录微信

### 方式 A：在 DSH 对话里发起（推荐）

在 DSH 对话中对助手说“连接微信”或“登录微信”。助手会调用 `weixin_login`，启动扫码流程并返回一个 `/weixin/login` 链接。打开链接、用微信扫码并确认；若微信要求数字验证码，在页面上填写。

登录成功后页面会显示微信已连接。之后在微信里给机器人发消息即可。`weixin_status` 可查看账号和监听状态。

### 方式 B：命令行登录

适合首次配置、DSH Web 尚未启动，或需要重新登录时：

```powershell
$env:DSH_HOME = "C:\Users\<you>\.dsh"   # 与运行 DSH 使用的 HOME 保持一致
npm run login
```

等价于：

```powershell
node dist/login-cli.js
```

CLI 会：

1. 打印 `QR_IMAGE=<绝对路径>` 并生成一张 PNG 二维码；
2. 把二维码内容打印为 `QR_URL=...`；
3. 等待扫码；若需要手机验证码，打印 `PIN_REQUIRED=1` 和 `PIN_FILE=<路径>`，将验证码写入该文件；
4. 成功后打印 `CONNECTED account=...`。

也可以在项目目录执行 `npx dsh-weixin-login`（npm link 或全局安装后）。

如果 DSH 插件已经在运行，CLI 新保存的账号不会自动被运行中的插件发现：重启 DSH 或重新加载插件即可；使用 DSH 内的 `weixin_login` 则登录成功后会自动启动监听。

## 配置

安装后可在 profile patch 中覆盖插件行配置：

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
    fileUploadRoots:
      - 'D:\Projects'
      - 'D:\Documents'
    permissionPreset: workspace-write
    approvalPolicy: never
    toolsDeny: [ask_user_question, plugin_manager]
    errorNotices: true
```

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `agentPreset` | DSH 默认 | 新建微信 Session 的 Agent preset |
| `workingDirectory` | DSH 默认工作区 | 微信 Agent 的 cwd |
| `botModel` | 未设置（跟随 DSH 默认模型） | 微信专用模型：`provider`、`model`；设置后每个微信轮次都使用该模型，与 DSH 全局默认模型互不影响 |
| `reasoningEffort` | `low` | 思考强度；只有当前模型明确声明支持该档位时才会应用，否则自动不生效并沿用模型默认值；设为 `null` 可关闭显式设置 |
| `organizeWorkspace` | `true` | 自动为机器人工作目录创建/复用 DSH 工作区，把微信会话从“未分组”归属进去 |
| `workspaceTitle` | 工作目录最后一段（如 `WeChatBot`） | 新建该工作区时使用的显示标题；工作区已存在时复用并保留已有标题 |
| `auditDirectory` | 未设置（不同步审计目录） | 插件管理的审计目录；导出的对话会同步到 `<auditDirectory>/dialogHistory`。相对路径按工作目录解析；目录由插件创建 |
| `powerManagement` | `[]`（禁用） | 允许微信 Agent 请求的电源动作，可选 `shutdown`、`reboot`、`hibernate`；为空时不注册 `power_management` 工具 |
| `permissionPreset` | `workspace-write` | 权限 preset；受 DSH sandbox 约束 |
| `approvalPolicy` | `never` | 微信没有 DSH 审批 UI，默认拒绝需要审批的动作 |
| `toolsDeny` | `ask_user_question`, `plugin_manager` | 禁止微信 Agent 调用的工具 |
| `followDefaultModel` | `true` | 未设置 `botModel` 时，每个微信轮次跟随 DSH 当前默认模型；设为 `false` 时保留会话创建时的模型 |
| `fileUploadRoots` | `[]` | 除机器人工作目录外，额外允许上传的本地目录；相对路径相对工作目录解析 |
| `fileUploadMaxBytes` | `104857600` (100 MiB) | 单个上传文件的最大字节数 |
| `errorNotices` | `true` | 失败时给微信发简短提示 |
| `replyProgressMessages` | `true` | 兼容上游配置；当前不转发工具进度 |
| `loginTimeoutMs` | `480000` | 二维码等待超时 |

## 工作区归属

微信插件通过 DSH 的 `workspaceRegistry` 自动整理会话：

- 为配置的 `workingDirectory`（示例 `D:\WeChatBot`）创建或复用同名工作区，默认标题为目录名（示例 `WeChatBot`）。
- 插件启动时做一次迁移，把尚未归属、ID 以 `weixin-` 开头且 header cwd 与工作区一致的旧会话挂进去；cwd 对应其他已有工作区的旧会话会归入那个工作区（例如早期在 `D:\Projects` 创建的旧会话会进入 `Projects` 工作区）。
- 之后新建的微信会话（包括 `/clear`、`/init`、`/compact` 产生的新会话）创建时立即归属到对应工作区。
- 已有归属的会话（包括手动移动到其他工作区的）不会被抢回；一次性迁移完成后，手动移出到未分组的会话也不会在下次启动时被补回。
- 工作区成员关系保存在 DSH 自身的 workspace registry 中，插件停用后仍然保留。`organizeWorkspace: false` 可完全关闭；`workspaceTitle` 可自定义新建工作区的标题。
- 该自动整理只影响 DSH 工作区分组，不改变会话 cwd、权限、审批或文件上传规则，也不删除任何旧会话。

DSH 的 Session header cwd 在创建时固定，现有接口不支持修改；因此工作目录变更前创建的旧会话不能改挂到新工作区，只能留在原工作区或未分组。

## 审计目录

`auditDirectory` 供插件后续存放审计相关信息，当前用于同步对话导出。示例配置为 `D:\WeChatBotAudit`。

- 插件启动时会创建（或复用）`auditDirectory` 及其下的 `dialogHistory` 子目录。
- 每次 `/export` 或 `/compact` 导出对话时，除了写入工作目录的 `history/<filename>`，还会把同一份 Markdown 同步到 `<auditDirectory>/dialogHistory/<filename>`。
- 两个目录使用同一个文件名；若任一目录已有同名文件，则两个目录一起追加 `-2`、`-3` 等后缀，不覆盖旧文件。
- 当前配置未设置回填：已有 `history` 文件不会自动复制到审计目录，只同步之后新导出的对话。
- 模型写入隔离依赖 DSH 的权限设置。当前 `permissionPreset: workspace-write`、`approvalPolicy: never`，且审计目录在工作区外；因此微信 Agent 不能写入审计目录。
- 若把 `auditDirectory` 放在机器人工作区内，或权限配置可能允许模型写到工作区外（例如 `danger-full-access` 或 `approvalPolicy: ask`），插件仍会同步，但会在启动日志以及导出/压缩回复中给出警告，提示审计目录可能被模型写入。
- 审计同步失败时：`/export` 仍保留工作目录的 history 文件，并在回复中报告同步失败；`/compact` 会中止压缩并保留原对话，避免在审计副本缺失时丢弃历史。
- 审计目录路径和写入由插件宿主进程完成，不依赖模型工具，也不在 `fileUploadRoots` 中暴露额外权限。

## 电源管理

配置 `powerManagement` 后，微信 Agent 会获得 `power_management` 工具。未配置或配置为空数组时不注册该工具，微信里完全无法触发电源操作。

```yaml
powerManagement:
  - shutdown
  - reboot
  - hibernate
```

支持的三个动作：

| 动作 | 实际命令 | 延时 |
| --- | --- | --- |
| `shutdown` | `shutdown.exe /s /t <秒>` | 支持，`delaySeconds` 默认 0（立即） |
| `reboot` | `shutdown.exe /r /t <秒>` | 支持，`delaySeconds` 默认 0（立即） |
| `hibernate` | `shutdown.exe /h` | 不支持；总是立即执行，传入的延时会被忽略并说明 |

不提供睡眠（sleep），也不支持 `shutdown /a` 取消已排期的系统关机。

### 确认机制

电源操作**不会**在工具调用时直接执行，确认流程由插件代码实现，而不是依赖模型自觉：

1. 模型调用 `power_management` 只登记一个待确认请求，工具返回 `confirmation_required`，不执行任何命令。
2. 本轮结束前，插件用代码生成的提示替换模型的最终回复，发给微信用户：

   ```text
   【电源操作确认】
   操作：重启（确认后 30 秒执行）
   注意：关机/重启会关闭正在运行的程序，未保存的工作可能丢失。
   请回复“确认”或“yes”执行；回复“取消”或“no”取消。
   本确认 5 分钟内有效；回复其他内容将取消本次请求。
   ```

3. 下一条微信消息由插件拦截：只有内容为 `确认` 或 `yes`（大小写、首尾标点/空白不影响）才执行；`取消` 或 `no` 取消；其他内容一律取消本次请求，并继续按普通消息交给 Agent 处理。
4. 待确认请求只保存在内存中，按微信 Session 隔离，5 分钟过期；插件重载或 DSH 重启后自动失效。
5. 确认后先返回一条“已确认执行”的回复，并留出约 300 ms 再调用系统命令，尽量避免关机瞬间回复还没发出。
6. 执行失败（如非 Windows、命令无法启动）只会在微信里报告失败，不会假装成功。

注意：确认 `shutdown` 或 `reboot` 后机器会停机，机器人随之离线；下次启动 DSH 插件才会恢复监听。

## 上传本地文件

`weixin_send_file` 只注册在微信 Agent 会话中，其他 DSH 会话不可见。机器人会在需要发送文件时调用它，例如：

```text
把 D:\WeChatBot\report.pdf 发给我
```

或先让机器人生成文件，再要求发送：

```text
在 D:\WeChatBot 下生成 report.txt，然后把它发给我
```

工具参数：

- `path`：必填，本地文件路径；相对路径按机器人的工作目录解析。
- `caption`：可选，随文件一起发送的说明文字。

行为与限制：

- 文件必须是已存在的普通文件，并位于机器人工作目录（示例 `D:\WeChatBot`）或 `fileUploadRoots` 额外允许的目录内；符号链接会按真实目标检查。
- 文件按扩展名自动走图片、视频或普通文件发送路径。发送成功时工具返回 `ok: true`，失败时返回具体错误。
- 默认单文件上限为 100 MiB，可用 `fileUploadMaxBytes` 调整；微信服务端或 CDN 仍可能拒绝超大或不受支持的文件。
- 是否支持文件传输取决于微信客户端和 Clawbot 服务；发送失败时机器人会收到工具错误并在对话中说明。

## Bot 指令

指令只接受扫码绑定者本人的消息，按行首命令匹配（不区分命令大小写）。以下命令不会作为普通对话内容发送给 DSH Agent。

### `/export [filename]`

将当前微信会话的对话历史导出为 Markdown 文档：

```text
/export
/export weekly-report
```

- 默认文件名为当前本地日期时间，如 `2026-12-15_21-57-53.md`。
- 文件写入机器人工作目录的 `history` 子目录，例如 `D:\WeChatBot\history\weekly-report.md`。
- 若配置了 `auditDirectory`，同一文件会同步到 `<auditDirectory>/dialogHistory/`，例如 `D:\WeChatBotAudit\dialogHistory\weekly-report.md`。
- 若目标文件名已存在，会自动追加 `-2`、`-3` 等后缀，不覆盖旧文件。
- 文档记录用户提示词、DSH 最终回复、收到的文件和发送的文件；不记录思考过程，也不记录文件内容。
- 导出后机器人会回复实际写入的 `history/...` 路径及审计目录副本路径。

### `/compact [instruction]`

先按默认时间文件名导出当前历史，再生成一份对话摘要，随后丢弃旧对话并开启新对话。摘要会作为隐藏上下文注入新会话，后续对话可以继续使用之前的重要信息。

```text
/compact
/compact 保留代码修改细节和待办事项
```

`instruction` 是附加给摘要过程的提示词，可选。只有摘要成功生成后才会切换；导出、审计同步或压缩失败时旧对话会保留。

### `/init [instruction]`

丢弃当前对话并开启新对话。如果提供了 `instruction`，它会作为新对话的第一条用户消息发送给 DSH，机器人会针对它给出回复；不提供时只返回新对话已开启的确认。

```text
/init
/init 你是一名严谨的代码审查助手
```

### `/clear`

立即创建并切换到新的空对话，不接受参数，也不发送初始提示词。旧对话的完整记录保留在 DSH 的会话存储中，不会被删除，之后也不会再带入新对话。

```text
/clear
```

会话映射保存在 `$DSH_HOME/weixin/bridge/sessions.json`。`/clear`、`/init` 或 `/compact` 只切换机器人当前使用的会话，旧会话仍完整保留在 DSH 的会话存储中供审计；机器人不会再把旧历史带入新对话。`/clear` 和无初始提示词的 `/init` 会立即创建新的空会话，行为与带初始提示词的 `/init` 一致。

## 安全

- 只有扫码绑定者本人的消息会被处理；其他发送者会被静默丢弃，同时写上游日志。
- 微信 Agent 默认在 `workspace-write` sandbox 中运行，需要审批的操作直接拒绝，且 `ask_user_question`、`plugin_manager` 默认禁用。
- 登录页 `/weixin/login` 继承 DSH Web 的登录保护，并使用一次性随机 token 关联登录会话；页面不加载外部资源，`Referrer-Policy: no-referrer`。
- 微信 token、bot token、上下文 token 只存在于 `$DSH_HOME/weixin` 下，状态目录中的账号文件权限为仅当前用户。请像保护 DSH 凭证一样保护它。
- 登录二维码等同于临时登录凭证：不要转发给他人。CLI 成功后会删除二维码 PNG 文件。

## 已知限制

- 仅一对一私聊，不支持群聊。
- 出站支持文本，以及通过 `weixin_send_file` 主动上传的本地文件；不会自动转发 DSH 内部产物或卡片。
- 不做流式输出；同一账号的消息按顺序处理，长回答会阻塞后续消息。
- 手机 PIN 登录页支持表单输入；CLI 通过 PIN 文件支持非交互输入。
- 依赖 DSH / OpenClaw 内部接口，升级后可能需要更新 vendored 源码与兼容 shim。
- 本版本不保证与 OpenClaw 3.0.0-beta-1 之外版本的接口兼容。

## 开发与验证

```powershell
npm run typecheck
npm run test
npm run build
```

- 单元测试覆盖：Session ID、消息分块、内容块提取、图片类型识别、配置默认值、登录页渲染、Agent 创建/恢复、权限与审批约束、微信运行时分发。
- 构建产物：`dist/index.js`（DSH Host bundle）和 `dist/login-cli.js`（命令行登录）。
- 详细方案与调研记录见 `docs/PLAN.md`。

## 目录结构

```text
src/index.ts                 DSH Host 插件入口、工具与登录页路由
src/agent-bridge.ts          DSH Agent 生命周期、事件收集、入站内容组装
src/account-manager.ts       微信账号长轮询生命周期
src/channel-runtime.ts       OpenClaw ChannelRuntime 兼容层
src/login-manager.ts         QR 登录、PIN、凭证保存、登录页状态
src/login-page.ts            登录页 HTML
src/login-cli.ts             独立扫码登录 CLI
src/shims/                   OpenClaw SDK 兼容 shim
src/vendor/openclaw-weixin/  上游微信传输源码（MIT）
```

## 许可与出处

`src/vendor/openclaw-weixin` 来自 Tencent 的 `openclaw-weixin` 项目（MIT），保留了原 `LICENSE` 与说明文档。其余桥接代码同样以 MIT 许可发布，见项目根目录 `LICENSE`。
