import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { dataDir, enginePort } from "./engine/paths.mjs"
import { browserOptions } from "./engine/browser.mjs"
import { withLoopbackNoProxy } from "./engine/net.mjs"
import { VERSION } from "./engine/version.mjs"

const PROVIDER = "muse-web"
const MODEL = "muse-spark"
const WAIT_HEARTBEAT_OPTION = "wait_heartbeat"
const VISIBLE_BROWSER_OPTION = "visible_browser"
const CONTROL_TIMEOUT_MS = 10_000
const ENGINE_START_MS = 20_000
// the engine's 15 minutes to sign in, then the test message it sends to the new account
const LOGIN_LIMIT_MS = 18 * 60_000
const MAX_POLL_MISSES = 20
const REFRESH_LEAD_MS = 10 * 60_000
// muse.ai names no limits. These are what one web prompt comfortably holds, so clients
// compact long conversations before the page has to take them.
const CONTEXT_TOKENS = 128_000
const OUTPUT_TOKENS = 16_000
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ENGINE_MAIN = path.join(HERE, "engine", "main.mjs")
const ICON = (() => {
  try {
    return `data:image/svg+xml;base64,${readFileSync(path.join(HERE, "icon.svg")).toString("base64")}`
  } catch {
    return ""
  }
})()

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// An engine at least as new as this plugin is kept: a Magpie that has not reloaded the plugin
// yet must not keep replacing the engine a newer copy of the plugin started.
function current(version) {
  if (!version) return false
  const a = String(version).split(".").map((part) => parseInt(part, 10) || 0)
  const b = String(VERSION).split(".").map((part) => parseInt(part, 10) || 0)
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0)
  return true
}

async function readJson(res) {
  try {
    return await res.json()
  } catch {
    return null
  }
}

async function isEngineKeyInvalid(res) {
  const body = await readJson(res.clone())
  return body?.error?.code === "engine_key_invalid"
}

function originFrom(value) {
  return String(value).trim().replace(/\/+$/, "").replace(/\/v1$/, "")
}

// A loopback address is this machine; anything else must be https, so the engine key and the
// account handle never cross a network in the clear. One engine shared by several machines is a
// pool of web accounts behind one key, which is why the documented setup keeps it on loopback.
function checkedOrigin(origin) {
  let url
  try {
    url = new URL(origin)
  } catch {
    throw new Error(`引擎地址不是有效的 URL：${origin}`)
  }
  const host = url.hostname.replace(/^\[|\]$/g, "")
  const local = host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host)
  if (!local && url.protocol !== "https:") {
    throw new Error(`引擎地址必须是本机回环（127.0.0.1 / localhost），或者用 https://；不向 ${origin} 明文发送 engine key 和账号句柄`)
  }
  return origin
}

function isOurs(input) {
  const id = input?.model?.providerID || input?.provider?.info?.id || input?.message?.model?.providerID || ""
  return id === PROVIDER || id === `${PROVIDER}-plugin`
}

function handleOf(auth) {
  const value = auth?.type === "api" ? auth.key : auth?.type === "oauth" ? auth.refresh || auth.access : ""
  return typeof value === "string" ? value.trim() : ""
}

function engineHeaders(key, handle) {
  const headers = {}
  if (handle) headers["x-muse-account"] = handle
  if (key) headers.authorization = `Bearer ${key}`
  return headers
}

function structured(windows) {
  if (!Array.isArray(windows)) return []
  // One malformed meter should not throw away the valid ones.
  return windows.filter((item) => {
    return item && typeof item.name === "string" && item.name.trim() !== "" && typeof item.used === "number" && item.used >= 0 && item.used <= 100
  })
}

export function buildEngineEnv(baseEnv = process.env, { visible = false, parentPid = process.pid } = {}) {
  const env = withLoopbackNoProxy(baseEnv)
  if (String(baseEnv.MUSE_WEB_PROXY || "").trim().toLowerCase() !== "direct") env.NODE_USE_ENV_PROXY = "1"
  else delete env.NODE_USE_ENV_PROXY
  if (!String(baseEnv.MUSE_WEB_BROWSER || "").trim() && visible) env.MUSE_WEB_BROWSER = "show"
  env.MUSE_WEB_PARENT_PID = String(parentPid)
  return env
}

export const MuseWebPlugin = async (input, options) => {
  const opt = options && typeof options === "object" ? options : {}
  const readOption = (key) => {
    try {
      const live = input?.magpie?.option?.(PROVIDER, key)
      if (typeof live === "boolean") return live
    } catch {}
    return opt[key] === true
  }
  const waitHeartbeat = () => readOption(WAIT_HEARTBEAT_OPTION)
  const visibleBrowser = () => readOption(VISIBLE_BROWSER_OPTION)
  // An engine named in options or MUSE_WEB_ENGINE is run by someone else; otherwise the plugin runs its own.
  const external = () => Boolean(String(opt.engine || process.env.MUSE_WEB_ENGINE || "").trim())
  const engineOrigin = () => checkedOrigin(originFrom(opt.engine || process.env.MUSE_WEB_ENGINE || `http://127.0.0.1:${enginePort()}`))
  const engineBaseURL = () => `${engineOrigin()}/v1`
  const engineKey = () => {
    const own = String(opt.key ?? process.env.MUSE_WEB_ENGINE_KEY ?? "").trim()
    if (own || external()) return own
    const file = path.join(dataDir(), "engine.key")
    return existsSync(file) ? readFileSync(file, "utf8").trim() : ""
  }

  // Every request to the local engine closes its connection: Bun's fetch reuses a pooled
  // keep-alive socket without checking it is alive, so one half-open socket to the engine
  // hangs every later call (oven-sh/bun#31894) — add an account and the plugin decides the
  // engine is down and starts another one on the same port. A loopback connection is cheap.
  const CLOSE = { connection: "close" }

  // The running engine's version, or "" when nothing of ours answers.
  async function running() {
    try {
      const res = await fetch(`${engineOrigin()}/v1/health`, { headers: CLOSE, signal: AbortSignal.timeout(1500) })
      const body = res.ok ? await readJson(res) : null
      return body?.engine === "muse-web" ? String(body.version || "?") : ""
    } catch {
      return ""
    }
  }

  async function retire() {
    await fetch(`${engineOrigin()}/v1/shutdown`, {
      method: "POST",
      headers: { ...engineHeaders(engineKey(), ""), ...CLOSE },
      signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
    }).catch(() => {})
    const end = Date.now() + 8000
    while (Date.now() < end && (await running())) await sleep(250)
  }

  let starting = null
  let startingForced = false
  let checkedAt = 0
  // Makes sure the bundled engine answers, starting it with this runtime (Magpie's Bun) if needed.
  function ensureEngine({ force = false } = {}) {
    if (external()) return Promise.resolve(true)
    if (!force && Date.now() - checkedAt < 30_000) return Promise.resolve(true)
    if (starting) {
      if (force && !startingForced) {
        return starting.then((ok) => (ok ? ok : ensureEngine({ force: true })))
      }
      return starting
    }
    startingForced = force
    starting = (async () => {
      const version = await running()
      if (current(version)) return true
      // An engine left from an older plugin version is replaced; same data dir, same accounts.
      if (version) await retire()
      const env = buildEngineEnv(process.env, { visible: visibleBrowser() })
      const child = spawn(process.execPath, [ENGINE_MAIN], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env,
      })
      child.on("error", () => {})
      child.unref()
      const end = Date.now() + ENGINE_START_MS
      while (Date.now() < end) {
        await sleep(300)
        if (current(await running())) return true
      }
      return false
    })().then((ok) => {
      if (ok) checkedAt = Date.now()
      return ok
    }).finally(() => {
      starting = null
      startingForced = false
    })
    return starting
  }

  // Returns null when the engine is down or silent, so callers never mistake that for a refused sign-in.
  async function control(pathname, method, handle, payload) {
    if (!(await ensureEngine())) return null
    const origin = engineOrigin()
    const headers = { ...engineHeaders(engineKey(), handle), ...CLOSE }
    if (payload !== undefined) headers["content-type"] = "application/json"
    try {
      return await fetch(`${origin}${pathname}`, {
        method,
        headers,
        ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
        signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
      })
    } catch {
      checkedAt = 0
      return null
    }
  }

  async function browserLogin(inputs = {}) {
    const browser = typeof inputs?.browser === "string" ? inputs.browser.trim() : ""
    const res = await control("/v1/login", "POST", "", browser ? { browser } : undefined)
    if (!res?.ok) {
      if (!res) throw new Error("muse-web 引擎没有启动；日志在数据目录的 engine.log")
      const errBody = await readJson(res)
      const detail = typeof errBody?.error?.message === "string" && errBody.error.message.trim() ? `：${errBody.error.message.trim()}` : ""
      throw new Error(`muse-web 引擎没能开始登录（HTTP ${res.status}）${detail}`)
    }
    const started = await readJson(res)
    if (!started?.id || !started?.url) throw new Error("muse-web 引擎返回的登录信息不完整")
    const { id, url } = started
    return {
      url,
      instructions: "在弹出的浏览器窗口里登录 muse.ai。登录后窗口会自动关闭，引擎再发一条测试消息，账号能回答才算登录成功。",
      method: "auto",
      async callback() {
        const end = Date.now() + LOGIN_LIMIT_MS
        let misses = 0
        while (Date.now() < end) {
          await sleep(1500)
          const poll = await control(`/v1/login/${id}`, "GET", "")
          if (!poll) {
            misses++
            if (misses >= MAX_POLL_MISSES) return { type: "failed", error: "muse-web 引擎连续不可达，无法继续查询登录状态" }
            continue
          }
          misses = 0
          if (!poll.ok) return { type: "failed", error: `muse-web 登录状态读不到（HTTP ${poll.status}）` }
          const state = await readJson(poll)
          if (!state || typeof state !== "object") return { type: "failed", error: "muse-web 登录状态格式无效" }
          if (state.status === "done") {
            const handle = typeof state.handle === "string" ? state.handle.trim() : ""
            if (!handle) return { type: "failed", error: "muse.ai 登录：引擎没有返回账号句柄" }
            const expires = Number.isFinite(state.expires) ? state.expires : Date.now() + 86_400_000
            return {
              type: "success",
              refresh: handle,
              access: handle,
              expires,
              ...(state.label ? { accountId: state.label } : {}),
              ...(state.label?.includes("@") ? { email: state.label } : {}),
            }
          }
          if (state.status === "failed") return { type: "failed", error: `muse.ai 登录：${state.error || "没有完成"}` }
        }
        return { type: "failed", error: "muse.ai 登录：没有在时限内完成" }
      },
    }
  }

  // Start (and so pre-warm) the engine as soon as Magpie loads the plugin, not at the first message.
  if (!external()) ensureEngine().catch(() => {})

  // An engine someone else runs may be on another machine, so its browsers are not ours to list.
  const browsers = external() ? [] : browserOptions()

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const was = cfg.provider[PROVIDER] ?? {}
      cfg.provider[PROVIDER] = {
        name: "Muse Web",
        npm: "@ai-sdk/openai-compatible",
        api: engineBaseURL(),
        ...was,
        models: {
          // Text in, text out through the web chat; images and files never reach the page.
          // Tools are told in the prompt and the model's <tool_call> tags come back as tool calls.
          [MODEL]: {
            name: "Muse Spark",
            reasoning: false,
            attachment: false,
            tool_call: true,
            modalities: { input: ["text"], output: ["text"] },
            limit: { context: CONTEXT_TOKENS, output: OUTPUT_TOKENS },
            cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
          },
          ...(was.models ?? {}),
        },
      }
    },

    auth: {
      provider: PROVIDER,
      maxConcurrency: 1,
      ...(ICON ? { icon: ICON } : {}),
      // magpie renews the sign-in this long before it ends, through refresh() below
      refreshLead: REFRESH_LEAD_MS,
      options: [
        {
          key: WAIT_HEARTBEAT_OPTION,
          label: "First-token wait heartbeat",
          description: "Send x-muse-wait-heartbeat: 1 so the engine emits lightweight reasoning_content ticks while waiting for Muse Spark's first token.",
          default: false,
          labels: { zh: "首字等待心跳" },
          descriptions: { zh: "请求头携带 x-muse-wait-heartbeat: 1，让引擎在等待 Muse Spark 首字期间发送轻量的 reasoning_content 进度提示。" },
        },
        {
          key: VISIBLE_BROWSER_OPTION,
          label: "Show browser window",
          description: "Start the bundled engine with MUSE_WEB_BROWSER=show so the browser window stays visible. Ignored when MUSE_WEB_BROWSER is set explicitly; takes effect when the engine starts.",
          default: false,
          labels: { zh: "显示浏览器窗口" },
          descriptions: { zh: "启动内置引擎时设置 MUSE_WEB_BROWSER=show 保持浏览器窗口可见。若已显式设置 MUSE_WEB_BROWSER 则以环境变量为准；下次启动引擎时生效。" },
        },
      ],
      methods: [
        {
          type: "oauth",
          label: "muse.ai（浏览器登录）",
          // Only a local engine can use a path from this machine; an external one keeps its own default.
          ...(browsers.length ? { prompts: [{ type: "select", key: "browser", message: "用哪个浏览器登录 muse.ai？（只列本机已装的 Chromium 系）", options: browsers }] } : {}),
          authorize: browserLogin,
        },
        { type: "api", label: "引擎账号 ID（高级：配合自己运行的引擎）", placeholder: "muse-xxxxxxxxxxxx" },
      ],
      async refresh(auth) {
        const handle = handleOf(auth)
        if (!handle) throw Object.assign(new Error("muse-web account has no engine handle"), { signIn: "expired" })
        const res = await control("/v1/session/refresh", "POST", handle)
        if (!res) throw new Error("engine unreachable")
        if (res.status === 401) {
          const body = await readJson(res)
          if (body?.error?.code === "engine_key_invalid") {
            throw new Error(body?.error?.message || "engine key invalid")
          }
          throw Object.assign(new Error("session refused"), { signIn: "expired" })
        }
        if (!res.ok) throw new Error("session refresh unavailable")
        const body = (await readJson(res)) || {}
        // muse.ai does not always expose a cookie expiry. Keep the account usable with the old
        // deadline when it is still in the future, otherwise give it a day and try again later.
        const expires = Number.isFinite(body.expires)
          ? body.expires
          : Number.isFinite(auth?.expires) && auth.expires > Date.now()
            ? auth.expires
            : Date.now() + 86_400_000
        return auth?.type === "oauth" ? { access: handle, refresh: handle, expires } : { expires }
      },
      async usage(getAuth) {
        const handle = handleOf(await getAuth())
        if (!handle) return { error: "muse-web account has no engine handle", signIn: "expired" }
        const res = await control("/v1/usage", "GET", handle)
        if (!res) return { error: "engine unreachable" }
        const body = (await readJson(res)) || {}
        if (res.status === 401) {
          if (body?.error?.code === "engine_key_invalid") {
            return { error: body?.error?.message || "engine key invalid" }
          }
          return { error: "session refused", signIn: "expired" }
        }
        if (!res.ok) return { error: "usage unavailable" }
        const text = (v) => (typeof v === "string" && v.trim() ? v.trim() : "")
        const card = {
          ...(text(body.plan) ? { plan: text(body.plan) } : {}),
          ...(text(body.user) ? { user: text(body.user) } : {}),
          ...(text(body.until) ? { until: text(body.until) } : {}),
        }
        const windows = structured(body.windows)
        if (windows.length) return { ...card, windows, signIn: "kept" }
        // No quota to show is not an error when the engine described the account.
        if (card.plan) return { ...card, windows: [], signIn: "kept" }
        return { error: text(body.error) || "no structured quota" }
      },
      async loader(getAuth) {
        return {
          baseURL: engineBaseURL(),
          async fetch(input, init) {
            const auth = await getAuth()
            const handle = handleOf(auth)
            if (!handle) throw Object.assign(new Error("muse-web account has no engine handle"), { signIn: "expired" })
            const isReq = input instanceof Request
            const incoming = new Headers(isReq ? input.headers : undefined)
            if (init?.headers) new Headers(init.headers).forEach((value, name) => incoming.set(name, value))
            const target = isReq ? input.url : input
            const method = init?.method ?? (isReq ? input.method : undefined)
            const body = init?.body !== undefined ? init.body : (isReq ? input.body : undefined)
            const signal = init?.signal ?? (isReq ? input.signal : undefined)
            const session = incoming.get("x-muse-session") || incoming.get("x-magpie-session")
            const isStreamBody = typeof ReadableStream !== "undefined" && body instanceof ReadableStream
            const send = async () => {
              await ensureEngine()
              const headers = new Headers(engineHeaders(engineKey(), handle))
              headers.set("connection", "close")
              for (const name of ["content-type", "accept"]) {
                const value = incoming.get(name)
                if (value) headers.set(name, value)
              }
              if (session) headers.set("x-muse-session", session)
              if (waitHeartbeat()) headers.set("x-muse-wait-heartbeat", "1")
              const reqInit = { method, headers, body, signal }
              if (isStreamBody) reqInit.duplex = "half"
              return fetch(target, reqInit)
            }
            let res
            try {
              res = await send()
            } catch (err) {
              // The engine may have been stopped or crashed since the last check; start it and try once more.
              const unretryable = isStreamBody || (isReq && input.bodyUsed)
              if (external() || unretryable || signal?.aborted || !(await ensureEngine({ force: true }))) throw err
              res = await send()
            }
            const out = new Headers(res.headers)
            out.delete("content-length")
            if (res.status === 401) {
              if (!(await isEngineKeyInvalid(res))) out.set("x-magpie-sign-in", "expired")
            } else if (res.ok) {
              out.set("x-magpie-sign-in", "kept")
            }
            return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out })
          },
        }
      },
    },

    "chat.headers": async (input, output) => {
      if (!isOurs(input)) return
      if (input.sessionID) output.headers["x-muse-session"] = input.sessionID
    },
  }
}
