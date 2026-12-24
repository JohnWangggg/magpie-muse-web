<p align="center"><img src="icon.svg" width="72" height="72" alt=""></p>

<h1 align="center">magpie-muse-web-connector</h1>

<p align="center">
  把 <a href="https://muse.ai">muse.ai</a> 接进 <a href="https://github.com/yetone/magpie">Magpie</a> 的
  <b>connector 版</b>：它不启动浏览器、不读 cookie、不 spawn 进程，只连接你自己运行的
  <code>muse-web</code> 引擎。
</p>

<p align="center">
  Provider id：<code>muse-web</code> · 模型：<code>muse-web/muse-spark</code> · 引擎需另行运行 · MIT
</p>

---

## 和完整版怎么选

| | 本 connector | [magpie-muse-web](https://github.com/JohnWangggg/magpie-muse-web) 完整版 |
|---|---|---|
| 引擎 | 你另行运行 | 插件自带，随 Magpie 启停 |
| 浏览器 | 引擎打开 | 引擎打开 |
| 读 cookie | 不读；cookie 在引擎自己的数据目录 | 引擎通过 CDP 读取并保存 |
| 启动进程 | 不启动 | 启动引擎和 Chrome |
| 安装 | npm 包 + 一个运行中的引擎 | 一个 npm 包，开箱即用 |
| 适合 | 引擎和 Magpie 在同一台机器上，只经本机回环连接；社区市场收录 | 只想在 Magpie 里点一下就用 |

两者使用同一个 provider id `muse-web`，**不要同时安装**。

## 先运行引擎

引擎和完整版是同一份代码，从 npm 装固定版本，不追分支：

```sh
npm i -g magpie-muse-web@0.8.0    # 换版本时改这个号
muse-web-engine
```

`muse-web-engine` 由这个包提供（就是 `engine/main.mjs`）。启动后它会打印监听地址和数据目录。默认：

```text
http://127.0.0.1:18611
```

`engine.key` 在数据目录里：

| 系统 | 文件 |
|---|---|
| macOS | `~/Library/Application Support/muse-web/engine.key` |
| Windows | `%APPDATA%\muse-web\engine.key` |
| Linux | `$XDG_DATA_HOME/muse-web/engine.key`，默认 `~/.local/share/muse-web/engine.key` |

引擎本来只监听 `127.0.0.1`。`MUSE_WEB_ENGINE` 也可以指向别的机器，但那时必须用 `https://`：
明文 HTTP 只允许回环地址，connector 会拒绝连接非回环的明文地址，engine key 和账号句柄不会明文过网。
把同一个引擎分给多台机器或多个 Magpie 实例，等于把多个网页账号放进一个账号池，不建议这样做。

## 安装和配置

```sh
magpie plugin add magpie-muse-web-connector

export MUSE_WEB_ENGINE=http://127.0.0.1:18611
export MUSE_WEB_ENGINE_KEY="$(cat "$HOME/Library/Application Support/muse-web/engine.key")"   # macOS
# Linux:   "$(cat "$HOME/.local/share/muse-web/engine.key")"
# Windows: 从 %APPDATA%\muse-web\engine.key 读取

magpie plugin login muse-web
```

也可以在 Magpie 的插件选项里设置 `engine`、`key`（优先级高于环境变量）以及开关 `wait_heartbeat`（首字等待心跳）。如果引擎通过反向代理对外提供 `https://` 访问，需要在引擎侧设置 `MUSE_WEB_ALLOWED_HOSTS` 放行反代域名。

## 两种登录方式

1. **在已运行的引擎里登录 muse.ai**：connector 调用引擎的 `POST /v1/login`，引擎打开一个浏览器窗口；
   你在窗口里登录，引擎验证账号能回答后把账号 ID 返回给 Magpie。connector 自己不打开浏览器、不读 cookie。
2. **引擎账号 ID**：引擎里已经有账号时，先列出来：

   ```sh
   curl -s -H "Authorization: Bearer $MUSE_WEB_ENGINE_KEY" \
     http://127.0.0.1:18611/v1/accounts
   ```

   把返回的 `id`（`muse-...`）粘贴到登录提示里。

## 它会做什么

- 每个账号在 Magpie 里是一个独立的 auth；Magpie 负责选号、换号、并发和额度卡片。
- 请求走 `POST /v1/chat/completions`，流式/非流式、工具调用、历史预算、`tool_choice` repair
  都由引擎负责，connector 只做转发。
- 会话 ID 通过 `x-muse-session`（或回退 `x-magpie-session`）传给引擎，`x-muse-account` 指定账号，`Authorization` 带 `engine.key`，且所有回环请求均带 `Connection: close`。
- 响应返回时，connector 会去掉 `content-length`、根据状态与错误码写入 `x-magpie-sign-in`（成功标 `kept`，账号过期 401 标 `expired`，`engine_key_invalid` 401 不误标账号过期），并保留 `error.code` / `Retry-After` 给 Magpie。

## 它不会做什么

- 不启动 `engine/main.mjs`，不启动 Chrome/Edge/Chromium/Brave。
- 不读取 `accounts.json`、不读取 cookie，也不把 cookie 写进 Magpie。
- 引擎没运行时不会自动拉起；请求会返回“引擎没有响应”，先去启动引擎。
- 不提供图片输入、生图/生视频接口；这些能力仍由引擎和 muse.ai 网页决定。

## 排查

| 现象 | 处理 |
|---|---|
| `muse-web 引擎没有响应` | 启动 `muse-web-engine`，确认 `MUSE_WEB_ENGINE` 地址和端口 |
| `引擎地址必须是本机回环` | 非回环的 `MUSE_WEB_ENGINE` 改成了明文 `http://`；换成 `https://` 或改回 `127.0.0.1` |
| `engine_key_invalid` / 401 | `MUSE_WEB_ENGINE_KEY` 与数据目录里的 `engine.key` 不一致（不会把账号标为过期） |
| `host_not_allowed` / 421 | 远程反代域名未加入引擎的 `MUSE_WEB_ALLOWED_HOSTS` |
| `account_unknown` / `session_expired` | 账号 ID 过期或引擎里已移除，重新登录 |
| `account_busy` / `quota_spent` | 引擎返回的 429；Magpie 会换号或等重置 |
| 所有账号都不可用 | 在引擎里重新登录；引擎日志在数据目录的 `engine.log` |

## English

A connector edition of [magpie-muse-web](https://github.com/JohnWangggg/magpie-muse-web): it talks to a
`muse-web` engine you run yourself. It never starts a browser, never reads cookie files
and never spawns a process. Install the engine at a pinned version and run it:

```sh
npm i -g magpie-muse-web@0.8.0
muse-web-engine
```

then set `MUSE_WEB_ENGINE` and `MUSE_WEB_ENGINE_KEY`, `magpie plugin add magpie-muse-web-connector` and
`magpie plugin login muse-web`. The address is loopback by default; an engine on another machine must be
`https://`, because plain HTTP is only accepted on loopback and the engine key and account handle are
never sent over the network in the clear. Use the full edition if you want the bundled engine. Same
provider id (`muse-web`), so install one, not both.

## 致谢

页面操作、会话续期和额度解析来自 [muse2api](https://github.com/czg86389-hub/muse2api)（MIT）；
完整版和 connector 共享同一套引擎协议。许可证见 `LICENSE`。
