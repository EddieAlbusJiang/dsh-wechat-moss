# 调研与实施方案

## 调研结论

1. `openclaw-weixin` 是 OpenClaw 的渠道插件。它的微信核心能力集中在：
   - `auth/login-qr.ts` 与 `auth/accounts.ts`：扫码登录、凭证持久化；
   - `api/api.ts`：`getUpdates` 长轮询、`sendMessage`、媒体上传下载；
   - `monitor/monitor.ts`：轮询、游标、入站日志、失败恢复；
   - `messaging/*`：鉴权、附件下载解密、引用缓存、消息过滤与发送。
2. 这些能力对 OpenClaw Agent 运行时的依赖集中在 `ChannelRuntime` 的少数接口：
   - `routing.resolveAgentRoute`
   - `session.resolveStorePath` / `recordInboundSession`
   - `reply.finalizeInboundContext` / `createReplyDispatcherWithTyping` / `dispatchReplyFromConfig`
   - `commands.shouldComputeCommandAuthorized`
   - `media.saveMediaBuffer`
3. 仓库还引用了若干 `openclaw/plugin-sdk/*` 模块。真正进入运行路径的只有账号 ID 规范化、临时目录、配置变更和 hook/typing 辅助函数；其余是类型导入。
4. DSH 当前 Web profile 已经提供 `agents`、`agentPresets`、`agentDefaultModel`、`permissions`、`approval`、`attachments` 和 `webServer` 等 Host 服务。因此可以让渠道传输层直接桥接到同一个 DSH 进程中的持久 Agent，而不需要另起 DSH 或 OpenClaw 进程。

## 方案

- 建立一个 DSH Host bundle：`dsh-wechat-moss`。
- 把 `openclaw-weixin` 的传输层源码作为 vendored 代码拷贝进项目，保留 MIT 许可和出处。
- 用构建时 alias 提供 `openclaw/plugin-sdk/*` 的最小兼容 shim；用自定义 `ChannelRuntime` 替代 OpenClaw 的回复/路由运行时，将最终回复交给 DSH Agent。
- 每个微信用户在 DSH 中对应一个稳定的 Session（由账号 ID 与用户 ID 哈希得到），保持多轮上下文与持久化。
- 新建 Session 时使用 DSH 的默认模型、默认 Agent preset，并套用可配置的权限 preset（默认 `workspace-write`）和审批策略（默认 `never`，避免无人值守的微信会话卡在 Web 审批弹窗）。
- 微信入站文本变成 DSH user message；图片走 DSH 附件服务成为模型可读的图片块；其他附件把本机路径交给 Agent。出站最终文本按 3500 字符分块；微信 Agent 还会获得 `weixin_send_file` 工具，用于上传工作目录内（或配置的额外目录内）的本地文件。
- 只允许扫码登录者本人的微信消息进入 Agent（复用上游账户 `userId` 的主人校验）。
- 登录方式：
  - DSH 内的 `weixin_login` 工具启动扫码登录，返回当前的 `/weixin/login` 页面；页面显示二维码、状态和必要时手机 PIN 表单。
  - 命令行 `dsh-weixin-login` 使用同一份状态目录，适合首次配置或无法打开 DSH 页面时使用。
- 登录页与工具不展示 token；凭证只写入 `$DSH_HOME/weixin/openclaw-weixin/accounts`。

## 验证办法

1. 纯函数和桥接逻辑的单元测试；构建 `dist/index.js` 与 CLI。
2. 扫码登录后安装 bundle，确认 DSH 中出现插件行和 `weixin_login` / `weixin_status` 工具。
3. 用本人微信发送文本消息，确认 DSH 会话被创建并返回回答。
4. 发送图片，确认 DSH 收到图片附件。
5. 重启或重载后继续同一微信用户的会话，确认历史续接。

## 非目标（首版）

- 微信群聊、多人会话隔离。
- 微信侧流式输出、消息编辑/撤回；文件回复仅通过显式的 `weixin_send_file` 工具触发。
- 在 DSH Web 中提供完整的微信账号管理 UI。
- 不保证与未来 OpenClaw / DSH 内部 API 的二进制兼容；版本不兼容时以更新 vendored 源码和 shim 为准。

## 实施结果（2026-12-15）

已完成并通过实际验证：

1. 构建 DSH Host bundle 并安装到 Web profile；插件行 `dsh-wechat-moss` 激活，`weixin_login`、`weixin_status` 工具与 `/weixin/login` 页面可用。
2. 通过 `weixin_login` 页面完成微信扫码登录；账号凭证保存在 `$DSH_HOME/weixin/openclaw-weixin/accounts`。
3. 微信文本消息 → DSH 持久会话 → 模型回复 → 微信收到回复，全链路验证通过。
4. 微信图片消息 → 下载解密 → DSH 图片附件 → 多模态模型识别并描述图片，验证通过。
5. 插件重载/重启后，微信会话恢复历史（`weixin-...` Session）；正在执行的轮次被中止时，入站日志保留为 interrupted 不自动重放。
6. 微信 Agent 专用 `weixin_send_file` 工具：校验文件真实路径、允许目录与大小上限后，经当前微信会话的上下文上传发送。
7. 微信专用思考强度配置 `reasoningEffort`，默认 `low`；每轮按当前模型声明的可选档位校验，不支持时自动省略该设置。
8. 微信机器人控制指令：`/export` 导出 Markdown 历史；`/compact` 先导出再摘要并切换新会话；`/init` 切换新会话并可带初始提示词；`/clear` 无提示词重置；`/help` 列出全部可用指令。指令回复统一以 `■ ` 开头。旧 DSH 会话记录始终保留；`/clear` 和无提示词的 `/init` 会立即创建一个新的空 DSH 会话。会话映射持久化到 `$DSH_HOME/weixin/bridge/sessions.json`。此外 vendored 通道层自身内置 `/echo`（回显 + 通道耗时）和 `/toggle-debug`（开关全链路耗时统计）两个斜杠指令，在到达 bridge 之前处理，不进入 Agent，回复同样带 `■ ` 前缀（已在 VENDORED.md 记录为本地改动）。所有以 `/` 开头的消息都按指令处理：未知或参数不正确的指令只回复一行拒绝提示，不发送给模型。
9. 工作区自动整理：为机器人 `workingDirectory` 创建/复用 DSH 工作区（默认标题为目录名，如 `WeChatBot`），启动时一次性迁移旧 `weixin-*` 会话（匹配 cwd 的进入 bot 工作区，其他进入其 cwd 对应的已有工作区），新建会话即时归属；已有归属和迁移后的手动移出保持不变。`organizeWorkspace`（默认 `true`）和 `workspaceTitle` 可配置，迁移标记保存在 `$DSH_HOME/weixin/bridge/workspace-migrations.json`。
10. 审计目录：新增 `auditDirectory`（示例配置 `D:\WeChatBotAudit`），启动时创建 `dialogHistory`；`/export` 与 `/compact` 将导出文档同步到 `<auditDirectory>/dialogHistory`，与工作区 history 使用同一无冲突文件名。模型写入隔离依赖工作区外路径 + workspace-write/never；审计目录位于工作区内或权限过宽时插件在启动日志和命令回复中警告。审计同步失败时 `/export` 仍保留 history 并报告失败，`/compact` 中止压缩。
11. 电源管理：新增 `powerManagement` 允许列表（`shutdown`、`reboot`、`hibernate`、`lock`），非空时给微信 Agent 注册 `power_management` 工具。工具只登记内存中的待确认请求；插件用代码生成确认提示替换最终回复，确认提示与确认结果同样以 `■ ` 开头。只有下一条用户消息为 `确认`/`yes` 才执行 `shutdown.exe /s|/r /t <秒>`、`shutdown.exe /h` 或 `rundll32.exe user32.dll,LockWorkStation`（休眠与锁屏忽略延时，始终立即）。`取消`/`no` 或其他内容都会取消，其他内容仍交给 Agent。请求按 Session 隔离、5 分钟过期、重载即失效；执行前先回复确认并留 300 ms 缓冲。
12. 会话命名：新建的微信会话通过 Host 的 Session Controller 重命名为 `MOSS-<日期>-<时间>`（本地时间），同时钉住标题、避免被自动标题覆盖；恢复的旧会话保留原标题，重命名失败只记日志、不影响本轮对话。
13. 智能体团队协作：新增 `agentTeam` 配置（默认 `false`）。开启后 bridge 在创建/恢复微信 Agent 时调用 Host 的 Team 服务把会话置为 Team 模式，机器人可作为 Team 根会话挂子代理（`subagent`/`subagent_fork`）并使用共享任务板；选择写入会话日志、重载后保留，失败只记日志不阻塞对话。
14. 初始提示词：仓库根目录新增固定文件 `initPrompt.md`。`/init` 每次重新读取该文件作为新会话的第一条用户消息发送（预热并回复）；若同时带 `/init <提示词>`，则拼接在初始提示词之后（空一行）。`/clear` 不读取也不发送初始提示词。文件缺失/为空/不可读时退回原行为并记日志；`initPromptFile` 可覆盖路径（相对插件包根目录解析）或设为 `null` 关闭。
15. 多步输出修复：此前桥接在整轮结束后只取最后一条非空 `assistant/message` 发送，导致一轮内前几步的可见输出丢失。现按 DSH 的 `step/start` / `step/end` 生命周期跟踪每一步：中间步骤的文本在下一步开始时通过现有 `delivery` 回调逐条发送（每步单独成消息，超长仍按 3500 字符分块，`kind: "step"`）；最后一步文本仍走原有最终回复路径（`kind: "final"`），因此电源确认替换最后一步、错误后缀、长度上限提示和 `assistant/attempt` 兜底保持不变。最后一步没有可见文本但前面步骤已发送时不再补发“已完成，没有文字输出”。`/export` 同步改为记录并渲染每一步助手输出（每步一个 `### DSH` 小节），不再只保留最终回复。

实现过程中发现并修复的上游兼容问题：

- Windows 上对目录句柄 fsync 返回 EPERM，导致入站日志写入失败、账号监听停止；现仅在非 Windows 上执行目录 fsync。
- 单张入站图片在 OpenClaw 上下文中放在 `MediaPath` 而不是 `media[]`，桥接最初漏读；已修复并增加测试。
- OpenClaw 的 `error-notice` 持久投递队列恢复在 DSH 中不存在，已关闭该恢复路径。
- vendored 源码中的动态 OpenClaw SDK 导入（error notice 队列）在打包后会抛 `Cannot find package 'openclaw'`，已改为 DSH 语义。
- DSH 会话会保留已记录的模型选择；桥接现默认在每个微信轮次跟随 DSH 当前默认模型（`followDefaultModel`），便于在 DSH 设置中切换模型后微信立即生效。
