// Connector edition: talk to a muse-web engine you run yourself. This package never starts a
// browser, never reads cookie files and never spawns a process; it only speaks HTTP to
// MUSE_WEB_ENGINE (or the `engine` option). Use the full magpie-muse-web package when you want
// the bundled engine.
const PROVIDER = "muse-web"
const MODEL = "muse-spark"
const WAIT_HEARTBEAT_OPTION = "wait_heartbeat"
const CONTROL_TIMEOUT_MS = 10_000
const LOGIN_LIMIT_MS = 18 * 60_000
const MAX_POLL_MISSES = 20
const REFRESH_LEAD_MS = 10 * 60_000
const CONTEXT_TOKENS = 128_000
const OUTPUT_TOKENS = 16_000
const DEFAULT_ENGINE = "http://127.0.0.1:18611"
const ICON = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PGRlZnM+PGxpbmVhckdyYWRpZW50IGlkPSJnIiB4MT0iMCIgeTE9IjAiIHgyPSIxIiB5Mj0iMSI+PHN0b3Agb2Zmc2V0PSIwIiBzdG9wLWNvbG9yPSIjNkQ1QkZGIi8+PHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjRTI1NDlBIi8+PC9saW5lYXJHcmFkaWVudD48L2RlZnM+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTUiIGZpbGw9InVybCgjZykiLz48cGF0aCBkPSJNMTQgNDdWMjFsMTIuNSAxNUwzOSAyMXYyNiIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjZmZmIiBzdHJva2Utd2lkdGg9IjYuNSIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIi8+PHBhdGggZD0iTTQ5LjUgOS41bDIuMyA2LjIgNi4yIDIuMy02LjIgMi4zLTIuMyA2LjItMi4zLTYuMi02LjItMi4zIDYuMi0yLjN6IiBmaWxsPSIjZmZmIi8+PC9zdmc+"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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
  return windows.filter((item) => {
    return item && typeof item.name === "string" && item.name.trim() !== "" && typeof item.used === "number" && item.used >= 0 && item.used <= 100
  })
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

function rewriteLoginUrl(rawUrl, origin) {
  try {
    const parsed = new URL(rawUrl, origin)
    const target = new URL(origin)
    const basePath = target.pathname.replace(/\/+$/, "")
    const loginPath = basePath && !parsed.pathname.startsWith(`${basePath}/`) ? `${basePath}${parsed.pathname}` : parsed.pathname
    if (parsed.origin !== target.origin || loginPath !== parsed.pathname) {
      return `${target.origin}${loginPath}${parsed.search}${parsed.hash}`
    }
    return parsed.toString()
  } catch {
    return rawUrl
  }
}

export const MuseWebConnectorPlugin = async (input, options) => {
  const opt = options && typeof options === "object" ? options : {}
  const readOption = (key) => {
    try {
      const live = input?.magpie?.option?.(PROVIDER, key)
      if (typeof live === "boolean") return live
    } catch {}
    return opt[key] === true
  }
  const waitHeartbeat = () => readOption(WAIT_HEARTBEAT_OPTION)
  const engineOrigin = () => checkedOrigin(originFrom(opt.engine || process.env.MUSE_WEB_ENGINE || DEFAULT_ENGINE))
  const engineBaseURL = () => `${engineOrigin()}/v1`
  const engineKey = () => String(opt.key ?? process.env.MUSE_WEB_ENGINE_KEY ?? "").trim()

  // Close every request to the engine so Bun does not hang on a half-open pooled socket
  // (oven-sh/bun#31894).
  const CLOSE = { connection: "close" }

  async function control(pathname, method, handle) {
    const origin = engineOrigin()
    try {
      return await fetch(`${origin}${pathname}`, {
        method,
        headers: { ...engineHeaders(engineKey(), handle), ...CLOSE },
        signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
      })
    } catch {
      return null
    }
  }

  function unreachable() {
    return new Error(`muse-web 引擎没有响应（${engineOrigin()}）。先启动引擎，并设置 MUSE_WEB_ENGINE / MUSE_WEB_ENGINE_KEY。`)
  }

  async function engineLogin() {
    const origin = engineOrigin()
    const res = await control("/v1/login", "POST", "")
    if (!res?.ok) {
      if (!res) throw unreachable()
      const errBody = await readJson(res)
      const detail = typeof errBody?.error?.message === "string" && errBody.error.message.trim() ? `：${errBody.error.message.trim()}` : ""
      throw new Error(`muse-web 引擎没有开始登录（HTTP ${res.status}）${detail}`)
    }
    const started = await readJson(res)
    if (!started?.id || !started?.url) throw new Error("muse-web 引擎返回的登录信息不完整")
    const { id } = started
    const url = rewriteLoginUrl(started.url, origin)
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
      ],
      methods: [
        { type: "oauth", label: "在已运行的引擎里登录 muse.ai", authorize: engineLogin },
        { type: "api", label: "引擎账号 ID（GET /v1/accounts 里的 id）", placeholder: "muse-xxxxxxxxxxxx" },
      ],
      async refresh(auth) {
        const handle = handleOf(auth)
        if (!handle) throw Object.assign(new Error("muse-web account has no engine handle"), { signIn: "expired" })
        const res = await control("/v1/session/refresh", "POST", handle)
        if (!res) throw unreachable()
        if (res.status === 401) {
          const body = await readJson(res)
          if (body?.error?.code === "engine_key_invalid") {
            throw new Error(body?.error?.message || "engine key invalid")
          }
          throw Object.assign(new Error("session refused"), { signIn: "expired" })
        }
        if (!res.ok) throw new Error("session refresh unavailable")
        const body = (await readJson(res)) || {}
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
          ...(text(body.asOf) ? { asOf: text(body.asOf) } : {}),
          ...(typeof body.stale === "boolean" ? { stale: body.stale } : {}),
        }
        const windows = structured(body.windows)
        if (windows.length) return { ...card, windows, signIn: "kept" }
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
            const headers = new Headers(engineHeaders(engineKey(), handle))
            headers.set("connection", "close")
            for (const name of ["content-type", "accept"]) {
              const value = incoming.get(name)
              if (value) headers.set(name, value)
            }
            if (session) headers.set("x-muse-session", session)
            if (waitHeartbeat()) headers.set("x-muse-wait-heartbeat", "1")
            const reqInit = { method, headers, body, signal }
            if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) reqInit.duplex = "half"
            let res
            try {
              res = await fetch(target, reqInit)
            } catch {
              throw unreachable()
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

export const MuseWebPlugin = MuseWebConnectorPlugin
