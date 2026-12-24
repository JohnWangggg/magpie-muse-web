# 更新记录

## 0.8.1 · 2026-12-24

- 修复了 0.8.0 在恢复浏览器会话时可能误报登出的问题。Chrome 要求 `__Host-` Cookie 只属于当前主机，现在通过 HTTPS URL 写入，避免整批 Cookie 被拒。
- 完整版和 Connector 0.2.1 保留用量读取时间与过期标记。浏览器闲置、读取失败或等待刷新时，旧读数会带上 `stale` 标记。
- 从插件入口移出内部启动辅助函数，避免宿主将其当成插件加载。
- 增加 Chrome 混合 Cookie 写入回归测试，修正 Windows 上两处使用固定路径分隔符的测试。

## 0.8.0 · 2026-12-24

- 修复：根治多对话串台（[#20](https://github.com/JohnWangggg/magpie-muse-web/issues/20)）——为 `Muse` 增加账号级异步互斥锁（解耦自 `accounts` 表），为会话增加 SHA-256 历史前缀指纹（编辑/分叉历史、子对话复用 `sessionID` 或账号 `A→B→A` 切换时自动开新对话），`router.push` 切换旧对话时确认气泡 DOM 已真实切换，客户端 Abort 时主动停止生成并清理 thread 映射，`reset` 分支同步清理旧映射。
- 修复：工具调用解析与流式稳定性——引入字符串感知平衡 JSON 扫描器，修复参数包含嵌套三反引号（如 `write_file` 写代码块）导致截断、以及多个无围栏 `tool_call` 块与尾随正文丢失（修复并完善 [#21](https://github.com/JohnWangggg/magpie-muse-web/pull/21) 的流式一致性和 `cursor` 边界）；修复 `settle()` 前端重排导致尾部扣留文本丢失；剥离代码块外的 `[[hatch_widget:...]]` / `<message_break/>` 而不破坏工具参数内容；历史 `callsAsText()` 截断保合法 JSON；`buildPrompt()` 预留工具说明预算、整轮裁剪不拆散 `tool_call`/`tool_result`、保留中途 `system` 消息且不再砍掉最新用户提问。
- 修复：安全与网络边界——移除 Chrome `--remote-allow-origins=*`（封堵本机 CDP 跨站窃取 Cookie 风险）和反向的 `--proxy-bypass-list=<-loopback>`；为引擎与子进程自动注入回环 `NO_PROXY`/`no_proxy`（包含 `[::1]`，采纳并完善 [#19](https://github.com/JohnWangggg/magpie-muse-web/pull/19)）；新增 `Host` 头防 DNS rebinding 校验（支持 `127.0.0.0/8` 与 `MUSE_WEB_ALLOWED_HOSTS` 反代白名单）以及 `POST /v1/login` 浏览器可执行路径白名单。
- 修复：页面/进程与存储可靠性——系统状态正则排除对话气泡正文，避免聊天内容误触发 `413` 或假死；死页检测 `page.closed` 快失败；`stopBrowser()` 支持 `SIGTERM → SIGKILL` 限时升级；Windows 跳过 `SingletonLock` 清理防误删活跃配置；`CDP` 同步异常与关闭清理所有挂起请求；`accounts.json` 损坏自动备份恢复，引入账号 `generation` 代次防旧刷新覆盖重登 Cookie（含已验证邮箱认回 handle 与 Cookie 删除语义修复）；`keepAlive()` 保留 401/二次轮询中的 Cookie 轮换。
- 修复：Connector 与插件层对齐——`connector/index.mjs` 补齐 `Connection: close`（`oven-sh/bun#31894`）、`x-magpie-sign-in` / `content-length` 处理及远程登录 URL（含子路径）改写；插件与 Connector 均区分 `401 engine_key_invalid`（不再误标账号过期）、支持 `Request` 实例与 `x-magpie-session` 回退、透传 `/v1/login` 错误信息、限制连续断连轮询次数；修复 `current()` 预发布版本解析与 `ensureEngine({ force: true })` 竞态；CI 改为执行 `npm test`。
- 新增：Magpie `auth.options` 开关——插件声明 `wait_heartbeat`（首字等待 `reasoning_content` 心跳，亦可通过 `MUSE_WEB_WAIT_HEARTBEAT=1` 开启）与 `visible_browser`（完整版可见窗口模式）；流式开启后每 15s 发送 SSE `: keep-alive` 保活帧且首字前保留真实 HTTP 状态码；显式拒绝 `n != 1` 与结构化 `response_format`（`400 unsupported_parameter`）；单账号续期 single-flight 去重；`/v1/usage` 增加 `asOf`/`stale`；`POLL_JS` 轮询频率降至 120ms；无歧义下划线/连字符工具名自动纠偏与 `>20` 工具集描述瘦身。
- 版本：connector 同步升为 `0.2.0`，安装示例里的引擎版本号升到 `0.8.0`。

## 0.7.7 · 2026-12-24

- 修复：添加第二个账号时报「muse-web 引擎没有启动」，但引擎其实一直在服务——插件到本机引擎的请求复用了 Bun 的 keep-alive 连接池，连接半开时后续请求全部超时（[oven-sh/bun#31894](https://github.com/oven-sh/bun/issues/31894)），插件于是每隔 20 秒新起一个引擎、发现端口被占又退出，登录回调一直停在「没有启动」。现在插件对引擎的请求（探测、登录、用量、聊天）都带 `Connection: close`，每次用新的回环连接。
- 版本：connector 同步为 `0.1.7`，安装示例里的引擎版本号升到 `0.7.7`。

## 0.7.6 · 2026-12-23

- 新增：`/v1/health` 返回 `browser`，写明最近一次启动用的是哪个浏览器、是否 macOS 私有副本（`isolated`）、是否还在运行。`isolated` 为 `false` 或没有这个字段，说明引擎在 0.7.4 之前（[#18](https://github.com/JohnWangggg/magpie-muse-web/issues/18) 的现象在 0.7.4 已修，报告用的是旧版）。
- 版本：connector 同步为 `0.1.6`，安装示例里的引擎版本号升到 `0.7.6`。

## 0.7.5 · 2026-12-15

- 修复：macOS 上克隆 Chrome 时带过来的扩展属性（`com.apple.FinderInfo`、`com.apple.macl`、`com.apple.provenance`）会让 `codesign` 报 `resource fork, Finder information, or similar detritus not allowed`，私有副本创建失败并悄悄回退到原 Chrome，点图标没窗口的问题再次出现。克隆后、签名前先执行 `xattr -cr` 清掉这些属性（[#17](https://github.com/JohnWangggg/magpie-muse-web/pull/17)）。
- 修复：macOS 上创建副本失败时不再回退到原浏览器——带 `com.google.Chrome` 的无头进程会占住日常 Chrome 的 app 身份；改为直接报错并说明检查方向。`MUSE_WEB_CHROME` 指向符号链接时同样生效。
- 版本：connector 同步为 `0.1.5`，安装示例里的引擎版本号升到 `0.7.5`。

## 0.7.4 · 2026-12-08

- 修复：macOS 上引擎的无头 Chrome 与日常 Chrome 共用 bundle ID，系统认为 Chrome 已在运行（只是没有窗口），点 Dock 里的图标不再打开浏览器窗口。引擎改从一份私有副本启动——APFS 克隆 + 改 `CFBundleIdentifier` 为 `com.magpie.muse-web.browser` + ad-hoc 重签，约 0.3 秒一次、不额外占盘，之后复用；克隆或签名失败时按原样启动，不影响使用（[#15](https://github.com/JohnWangggg/magpie-muse-web/issues/15)）。
- 修复：`MUSE_WEB_CHROME` 指向符号链接时也能找到它所在的 `.app`；浏览器更新会生成新副本，旧副本一个月后自动清理。
- 版本：connector 同步为 `0.1.4`，安装示例里的引擎版本号升到 `0.7.4`。

## 0.7.3 · 2026-11-30

- 修复：zh-TW 页面文案接入——`正在連線`、`仍在傳送中`、`已用完使用額度`、`訊息…過長`、`登入` 不再漏判；`openTab` 和首字超时里的「正在連線 / 正在預熱」也走同一组常量，zh-TW 页面首次加载不再直接报「页面加载超时」（[#14](https://github.com/JohnWangggg/magpie-muse-web/pull/14)）。
- 修复：发送按钮按精确文案（`发送`/`發送`/`傳送`/`Send`，可带「消息/message」）或 `data-testid` 里的 `send` 识别，正文里只是提到「发送」的按钮不再被点到；查找仍是 composer → 逐级上溯 → 全页兜底并排除侧栏。
- 修复：一轮生成失败（首字超时、发送无响应、回复超时）后丢弃该账号保留的页面，下一次请求重新开页，避免 textarea 还在、VM 连接已死的页面被一直复用；页面明确拒收过长消息时不丢页。
- 版本：connector 同步为 `0.1.3`，安装示例里的引擎版本号升到 `0.7.3`。

## 0.7.2 · 2026-11-29

- 安全：回环判断只认 IP 字面量——`127.attacker.example`、`127.0.0.1.nip.io` 这类以 `127.` 开头的域名不再被当成本机，明文 HTTP 下 engine key 和账号句柄不会发出去；`127.0.0.0/8` 的 IP 写法仍受支持。
- 版本：connector 同步为 `0.1.2`，安装示例里的引擎版本号升到 `0.7.2`。

## 0.7.1 · 2026-11-29

- 新增：引擎从 npm 装固定版本就能跑——`npm i -g magpie-muse-web@0.7.1` 后执行 `muse-web-engine`（包里的 `engine/main.mjs`），不再需要 `git clone` 后手动 `node engine/main.mjs`。市场里的 connector 版按这个方式安装引擎。
- 安全：connector 和完整版只向本机回环（`127.0.0.1` / `localhost` / `::1`）发送 engine key 和账号句柄；`MUSE_WEB_ENGINE` 指向别的机器时必须用 `https://`，非回环的明文 HTTP 地址会被拒绝并在错误里点名，不再把 key 和账号句柄明文发出去。
- 文档：connector 版删掉“服务器 / 多 Magpie 实例共享一个引擎”的建议——共享等于把多个网页账号放进一个账号池；排错表补了地址被拒的条目。

## 0.7.0 · 2026-11-22

- 新增：本机装了多个 Chromium 系浏览器时，登录前先让你选一个；候选是本机已安装的 Chrome、Edge、Chromium、Brave，`MUSE_WEB_CHROME` 指定的仍排第一。选择只影响这一次登录窗口，日常浏览器的登录态照旧不会被使用（[#13](https://github.com/JohnWangggg/magpie-muse-web/pull/13)）。
- 修复：Linux 上的 `microsoft-edge`、`microsoft-edge-stable` 会被标成 Google Chrome；同一个浏览器的多个可执行文件（如 `google-chrome`、`google-chrome-stable`、`/opt/google/chrome/chrome`）不再重复列出。
- 测试：新增 Linux / Windows 路径下的浏览器选择列表用例，三平台 CI 通过。

## 0.6.1 · 2026-11-18

- 新增：引擎的 `GET /v1/accounts`，返回账号 handle、名称和过期时间，不返回 cookie；供 connector 版选择账号和诊断使用。
- 新增：`connector/` 独立包 `magpie-muse-web-connector@0.1.0`。它不启动浏览器、不读 cookie、不 spawn 进程，只连接已运行的 `MUSE_WEB_ENGINE`；使用同一个 provider id `muse-web`。
- 修复：`dataDir()` 在 Windows 上模拟 darwin/linux 时用 `path.join` 产生反斜杠；改用 `path.posix.join`，真实平台行为不变。
- 测试：connector 的 6 个契约测试加入根 `npm test` 与三平台 CI。

## 0.6.0 · 2026-11-18

- 修复：muse.ai 在 `/api/session` 返回 200、但没有分配 workspace 时可能同时轮换 cookie；旧实现先抛错、后解析 `Set-Cookie`，导致账号继续使用已被撤销的 cookie（移植 muse2api v1.6.11 的修复）。现在先合并并持久化 `Set-Cookie`，再把错误交给调用方。
- 修复：发送按钮不再全页搜索 `send`，而是先限定在 textarea 所在的 composer 容器内，并排除 Stop/取消，避免点到侧栏按钮（移植 muse2api v1.6.10 的修复）。
- 修复：流式回答中途失败时补 `data: [DONE]`，客户端不会一直等到超时；错误事件带 `stream_interrupted`。
- 新增：错误响应带机器可读的 `error.code`（`session_expired`、`account_busy`、`quota_spent`、`prompt_too_long`、`vm_warming`、`page_unavailable`、`send_failed` 等），429/503 带 `Retry-After`。
- 新增：历史预算约 40 万字符 / 80 轮，超出时保留 system 与最近若干轮并注明省略条数；页面明确拒收过长消息时返回 413 `prompt_too_long`。
- 新增：`tool_choice` 为 `required` 或指定工具时，模型只回文本会追加一次 repair 提示；仍不调用返回 422 `tool_call_not_parsed`。
- 新增：登录后的测试消息在 VM 预热类失败时重试最多 3 次（Auth/Quota 不重试），降低首次登录偶发失败。
- 其他可靠性：`engine.key` 用 `wx` 排他创建，两个引擎同时启动不会各自装一把钥匙；refresh 拿不到 expiry 时回退到旧值/一天后；额度窗口逐条过滤，坏掉一项不再丢掉全部；错误体和日志里的 Bearer/token/hatch cookie 会脱敏。
- 文档：补 `MUSE_WEB_ENGINE_KEY`、`MUSE_WEB_SITE`、安全边界、错误码表，以及与 `magpie-muse-auth`（Meta API）的对比；安装优先写 npm 包名。
- 版本：0.6.0。

## 0.5.10 · 2026-11-11

- 说明：登录会开两个窗口。系统默认浏览器里的是本机进度页，真正登录在引擎另开的 Chrome、Edge、Chromium 或 Brave 窗口里；不会用日常浏览器的登录态，Firefox 不能当登录窗口（[#12](https://github.com/JohnWangggg/magpie-muse-web/issues/12)）。进度页正文也写明了这一点。

## 0.5.9 · 2026-11-09

- 修复：muse.ai 已经在聊天里生成了图片，引擎只读气泡里的文字，图片和写在 `.prose` 外面的说明都不会返回（[#11](https://github.com/JohnWangggg/magpie-muse-web/issues/11)）。现在把最新回复气泡里的图片、视频附在文字后面；`blob:` 地址会转成 data URL。仍不提供单独的生图、生视频接口。

## 0.5.8 · 2026-11-05

- 修复：muse.ai 先输出一句进度、停止按钮消失后才写工具调用时，引擎会把回复提前判定为结束，客户端只收到进度文字（[#10](https://github.com/JohnWangggg/magpie-muse-web/pull/10)）。工具请求现在在文字静止后等待 4 秒；停止按钮消失时会重新开始计时。
- 普通聊天不启用这段等待（0.5 秒），避免每条回复都多等 4 秒；停止按钮一直存在时的上限从约 4.8 秒调整为 15 秒。
- 回归测试覆盖“暂停后写工具调用”和“停止按钮长时间存在后才写工具调用”。

## 0.5.7 · 2026-11-05

- 修复：工具调用解析过宽，模型解释或引用 `{"name":"shell",...}` 时会被当成真实调用执行，引用内容还会从回复里消失（[#8](https://github.com/JohnWangggg/magpie-muse-web/issues/8)）。现在只执行明确的 `<tool_call>`、`tool_call` 代码块，或整段回复就是该 JSON / 带 `tool_call` 标签的 JSON；正文里引用的 JSON 保持文本。
- 修复：引擎以 detached 方式启动后不会随 Magpie 退出，关掉 Magpie 后仍在后台每 30 分钟续期、唤醒账号虚拟机（[#9](https://github.com/JohnWangggg/magpie-muse-web/issues/9)）。插件现在把 Magpie 的 pid 传给引擎，父进程消失后引擎自行退出；手动运行 `node engine/main.mjs` 不受影响。

## 0.5.6 · 2026-11-03

- 修复：多轮工具调用时，空输出的工具结果（例如 `mkdir`、`mv` 这类没有 stdout 的命令）会被丢掉，引擎误以为没有新消息，把整段历史重新发进已有对话，模型于是复读上一轮内容或说“正在等待执行结果”后提前结束（[#7](https://github.com/JohnWangggg/magpie-muse-web/issues/7)）。空结果现在写成「（无输出）」照常发送。
- 修复：同一轮并行调用多个工具时，只有最后一个结果会发给页面。现在最后一个 assistant 回复之后的所有结果按顺序一起发送。

## 0.5.5 · 2026-11-02

- 修复：代理环境变量末尾带斜杠（如 `https_proxy=http://127.0.0.1:7897/`）时，`--proxy-server` 里的斜杠让 Chrome 丢弃代理，登录窗口打不开 muse.ai 并报 `ERR_NO_SUPPORTED_PROXIES`（[#4](https://github.com/JohnWangggg/magpie-muse-web/issues/4)）。代理 URL 现在统一去掉尾部斜杠，环境变量、`MUSE_WEB_PROXY` 和系统代理都一样。
- 修复：Windows 上 Chrome 在启动阶段退出时只报 `browser exited during start`，看不到真正原因（[#5](https://github.com/JohnWangggg/magpie-muse-web/issues/5)）。现在错误里带上退出码（或信号）和 Chrome 自己写到 stderr 的最后几行；窗口模式还加了 `--disable-background-mode` 和 `--new-window`，避免后台常驻的 Chrome 接手新实例后立即退出。
- 登录资料目录里的临时 Chrome 进程不再留在后台：引擎关掉窗口时一并退出。

## 0.5.4 · 2026-10-27

- 修复：muse.ai 不再下发 `hatch_gw` 和 `hatch_vml`，登录会停在「正在打开聊天页领取会话」直到超时（[#2](https://github.com/JohnWangggg/magpie-muse-web/issues/2)、[#3](https://github.com/JohnWangggg/magpie-muse-web/issues/3)）。现在有 `hatch_sess` 和 `hatch_native_auth_device` 就确认会话。这两个 cookie 以后如果又出现，仍然会保存。

## 0.5.3 · 2026-10-26

- 额度卡片认繁体界面：每星期、每週、額外、永不過期，以及设置菜单里的「設定」。用量仍从进度条读取。
- 登录不再等待 `hatch_gw`。它只是网关缓存，有就保存；会话是否完成看 `hatch_sess`、`hatch_vml` 和 `hatch_native_auth_device`。

## 0.5.2 · 2026-10-15

- 修复：0.5.1 起每次启动浏览器都换一个新的资料目录，Chrome 会往里重新下载组件和本地模型，每次约 100 MB。现在关掉了这些下载，新目录保持在几 MB。

## 0.5.1 · 2026-10-15

- 修复：上一个 Chrome 没退干净、还占着浏览器资料目录时，新的浏览器起不来，请求一直返回 503（Windows 上是 `browser exited during start`）。
  引擎的浏览器现在每次用一个新的临时资料目录，关闭时删除；不再强删 Chrome 的锁文件。账号登录信息照旧从账号存储写入，不受影响。感谢 [@lesnolie](https://github.com/lesnolie)（[#1](https://github.com/JohnWangggg/magpie-muse-web/pull/1)）。
- 引擎被强制结束或断电时留下的临时资料目录，下次启动浏览器时自动清理；仍有浏览器在用的不动。

## 0.5.0 · 2026-10-14

- 大幅提速：每个账号只开一个页面并保持和虚拟机的连接，会话之间用页面自己的路由切换对话，不再开新标签或重新加载。
  新会话和切回旧会话，准备页面从 10～37 秒降到约 0.5 秒，首字 2～5 秒。
- 修复：中文界面显示「正在连接…」「仍在发送中」时，引擎当成已就绪就发送，消息卡住直到首字超时。
- 调用方中途断开、上一条回答还在生成时，先点停止按钮，不再重新加载页面。
- 读回答不再扫描整页 DOM；续期 cookie 不再挡住已经打开的页面；页面还在连接时，加载时限延长一次。

## 0.4.1 · 2026-10-13

- 修复：电脑睡眠或闲置很久后，引擎和浏览器的连接断开，之后每个请求都立刻失败（`503 Target.createTarget: connection closed`），只能重启引擎。
  现在连接一断就放下这个浏览器，下一个请求自动开一个新的；引擎日志会记一行 `browser lost`。

## 0.4.0 · 2026-10-13

首个公开版本。

- 工具调用：请求带 `tools` 时，工具写进提示词，模型以 `tool_call` 代码块回答，解析成标准的 `tool_calls`，流式和非流式都支持。
  提示词讲明用户的电脑不是模型自己的云端虚拟机，否则它会在自己的虚拟机里执行命令。
- 登录后发一条测试消息，账号能回答才算登录成功；额度已用完的账号也算成功。
- 消息里的图片、文件换成「[图片]」「[文件]」字样，不再让整条请求失败。
- 修复：页面把列表符号等渲染掉时，回答的开头会重复几遍。
- 修复：回答下方的“建议回复”按钮文字混进回答。
- 修复：读额度失败后没有等 2 分钟就重试。
- 引擎日志记录带工具的请求调用了哪些工具。

## 0.3.0

- 在浏览器窗口里登录 muse.ai；同一个账号再登录会更新原账号，不会多出一个。
- 每个账号一个浏览器上下文，每个 Magpie 会话一个标签页；同一会话继续聊时只发最新一条消息。
- 引擎启动和登录后预热账号；闲置 60 分钟关浏览器；每 6 小时续期并唤醒一次闲置账号的虚拟机。
- 额度卡片读取 muse.ai 设置页的「每周」和「额外额度」，带重置时间。
- 额度用完立刻返回 429，登录失效返回 401，账号忙时返回 429，由 Magpie 换号。
- 插件图标；支持 macOS、Windows、Linux（Linux 无桌面时会说明无法打开登录窗口）。
