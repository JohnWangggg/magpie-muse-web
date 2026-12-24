import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { MuseWebConnectorPlugin } from "./index.mjs"

let server, base
let mode = "ok"
const seen = []

before(async () => {
  server = http.createServer((req, res) => {
    let body = ""
    req.on("data", (chunk) => { body += chunk })
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body })
      const send = (status, value) => {
        const data = JSON.stringify(value)
        res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data) })
        res.end(data)
      }
      if (mode === "session_expired") {
        return send(401, { error: { message: "session refused", type: "authentication_error", code: "session_expired" } })
      }
      if (mode === "engine_key_invalid") {
        return send(401, { error: { message: "bad engine key", type: "authentication_error", code: "engine_key_invalid" } })
      }
      if (mode === "login_error" && req.url === "/v1/login") {
        return send(500, { error: { message: "browser launch failed", code: "login_failed" } })
      }
      if (req.url === "/v1/health") return send(200, { engine: "muse-web", version: "0.6.0", accounts: 1 })
      if (req.url === "/v1/accounts") return send(200, { accounts: [{ id: "muse-abc", label: "muse.ai test" }] })
      if (req.url === "/v1/login" && req.method === "POST") {
        const url = mode === "remote_login"
          ? "http://127.0.0.1:18611/login/login-1?tab=qr"
          : "http://127.0.0.1/login/login-1"
        return send(200, { id: "login-1", url })
      }
      if (req.url === "/v1/login/login-1") return send(200, { status: "done", handle: "muse-abc", expires: Date.now() + 86_400_000, label: "muse.ai test" })
      if (req.url === "/v1/session/refresh") return send(200, { expires: Date.now() + 86_400_000 })
      if (req.url === "/v1/usage") return send(200, {
        plan: "muse.ai · 已就绪",
        user: "muse.ai test",
        windows: [{ name: "每周", used: 12, resetsAt: "2026-11-25T00:00:00.000Z" }],
      })
      if (req.url === "/v1/chat/completions") return send(200, { ok: true })
      send(404, { error: { message: "not found" } })
    })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  base = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  await new Promise((resolve) => server.close(resolve))
})

const boot = (engine = base, key = "secret") => MuseWebConnectorPlugin({}, { engine, key })

test("config points the provider at the running engine", async () => {
  const hooks = await boot()
  const cfg = {}
  await hooks.config(cfg)
  const provider = cfg.provider["muse-web"]
  assert.equal(provider.api, `${base}/v1`)
  assert.equal(provider.models["muse-spark"].tool_call, true)
  assert.equal(provider.models["muse-spark"].limit.context, 128_000)
})

test("both sign-in methods are offered, without a browser of its own", async () => {
  const hooks = await boot()
  assert.deepEqual(hooks.auth.methods.map((m) => m.type), ["oauth", "api"])
  assert.equal(hooks.auth.maxConcurrency, 1)
  assert.equal(typeof hooks.auth.methods[0].authorize, "function")
})

test("an engine off this machine has to be https", async () => {
  for (const distant of ["http://10.0.0.7:18611", "http://127.attacker.example:18611", "http://127.0.0.1.nip.io:18611"]) {
    const clear = await boot(distant)
    await assert.rejects(clear.config({}), /本机回环/)
  }
  const near = await boot("http://127.0.0.1:18611")
  const plain = {}
  await near.config(plain)
  assert.equal(plain.provider["muse-web"].api, "http://127.0.0.1:18611/v1")
  const secure = await boot("https://engine.example")
  const cfg = {}
  await secure.config(cfg)
  assert.equal(cfg.provider["muse-web"].api, "https://engine.example/v1")
})

test("the loader forwards the account handle and engine key", async () => {
  const hooks = await boot()
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: "muse-abc" }))
  const res = await loader.fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-muse-session": "s1" },
    body: "{}",
  })
  assert.equal(res.status, 200)
  const hit = seen.filter((item) => item.url === "/v1/chat/completions").at(-1)
  assert.equal(hit.headers.authorization, "Bearer secret")
  assert.equal(hit.headers["x-muse-account"], "muse-abc")
  assert.equal(hit.headers["x-muse-session"], "s1")
})

test("usage and refresh come from the engine", async () => {
  const hooks = await boot()
  const card = await hooks.auth.usage(async () => ({ type: "api", key: "muse-abc" }))
  assert.equal(card.plan, "muse.ai · 已就绪")
  assert.equal(card.windows[0].name, "每周")
  assert.equal(card.signIn, "kept")
  const refreshed = await hooks.auth.refresh({ type: "api", key: "muse-abc", expires: 1 })
  assert.ok(refreshed.expires > Date.now())
})

test("sign-in goes through the engine and returns its handle", async () => {
  const hooks = await boot()
  const method = hooks.auth.methods[0]
  const login = await method.authorize()
  assert.equal(login.method, "auto")
  assert.match(login.url, /\/login\/login-1$/)
  const done = await login.callback()
  assert.equal(done.type, "success")
  assert.equal(done.refresh, "muse-abc")
})

test("an engine that is down is a clear error, not a made-up sign-in", async () => {
  const hooks = await boot("http://127.0.0.1:1", "secret")
  await assert.rejects(hooks.auth.refresh({ type: "api", key: "muse-abc" }), /引擎没有响应/)
  await assert.rejects(hooks.auth.methods[0].authorize(), /引擎没有响应/)
})

test("connector closes connections, sets sign-in headers, and strips content-length", async () => {
  mode = "ok"
  seen.length = 0
  const hooks = await boot()
  await hooks.auth.usage(async () => ({ type: "api", key: "muse-abc" }))
  await hooks.auth.refresh({ type: "api", key: "muse-abc", expires: 1 })
  const login = await hooks.auth.methods[0].authorize()
  await login.callback()
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: "muse-abc" }))
  const okRes = await loader.fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  })
  assert.equal(okRes.status, 200)
  assert.equal(okRes.headers.get("x-magpie-sign-in"), "kept")
  assert.equal(okRes.headers.has("content-length"), false)

  for (const url of ["/v1/usage", "/v1/session/refresh", "/v1/login", "/v1/login/login-1", "/v1/chat/completions"]) {
    const hit = seen.find((item) => item.url === url)
    assert.ok(hit, `expected hit for ${url}`)
    assert.equal(hit.headers.connection, "close", `${url} should send Connection: close`)
  }

  mode = "session_expired"
  try {
    const expiredRes = await loader.fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
    assert.equal(expiredRes.status, 401)
    assert.equal(expiredRes.headers.get("x-magpie-sign-in"), "expired")
    assert.equal(expiredRes.headers.has("content-length"), false)
    const expiredBody = await expiredRes.json()
    assert.equal(expiredBody.error.code, "session_expired")
  } finally {
    mode = "ok"
  }
})

test("connector does not mark engine_key_invalid 401 as signIn expired", async () => {
  mode = "engine_key_invalid"
  const hooks = await boot()
  try {
    await assert.rejects(
      () => hooks.auth.refresh({ type: "api", key: "muse-abc" }),
      (err) => err.signIn === undefined && /bad engine key/.test(err.message),
    )
    const usage = await hooks.auth.usage(async () => ({ type: "api", key: "muse-abc" }))
    assert.equal(usage.signIn, undefined)
    assert.match(usage.error, /bad engine key/)
    const loader = await hooks.auth.loader(async () => ({ type: "api", key: "muse-abc" }))
    const res = await loader.fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), null)
    const body = await res.json()
    assert.equal(body.error.code, "engine_key_invalid")
  } finally {
    mode = "ok"
  }
})

test("connector loader supports Request instances and x-magpie-session fallback", async () => {
  seen.length = 0
  const hooks = await boot()
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: "muse-abc" }))
  const req = new Request(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-magpie-session": "conn-sess-7",
    },
    body: JSON.stringify({ hello: true }),
  })
  const res = await loader.fetch(req)
  assert.equal(res.status, 200)
  const hit = seen.find((item) => item.url === "/v1/chat/completions")
  assert.equal(hit.method, "POST")
  assert.equal(hit.headers["x-muse-session"], "conn-sess-7")
  assert.match(hit.body, /hello/)
})

test("connector rewrites login URL origin to engine origin and surfaces login errors", async () => {
  mode = "remote_login"
  try {
    const hooks = await boot()
    const started = await hooks.auth.methods[0].authorize()
    assert.equal(started.url, `${base}/login/login-1?tab=qr`)

    mode = "login_error"
    await assert.rejects(
      () => hooks.auth.methods[0].authorize(),
      /browser launch failed/,
    )
  } finally {
    mode = "ok"
  }
})

test("remote connector rewrites loopback login URL to https engine origin (including subpath)", async () => {
  const realFetch = globalThis.fetch
  let expectedUrl = "https://engine.remote.example/v1/login"
  globalThis.fetch = async (url, init) => {
    assert.equal(url, expectedUrl)
    assert.equal(init.headers.connection, "close")
    return new Response(
      JSON.stringify({ id: "login-r1", url: "http://127.0.0.1:18611/login/login-r1?x=1" }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  try {
    const hooks = await boot("https://engine.remote.example", "secret")
    const started = await hooks.auth.methods[0].authorize()
    assert.equal(started.url, "https://engine.remote.example/login/login-r1?x=1")

    expectedUrl = "https://engine.remote.example/muse-web/v1/login"
    const subHooks = await boot("https://engine.remote.example/muse-web", "secret")
    const subStarted = await subHooks.auth.methods[0].authorize()
    assert.equal(subStarted.url, "https://engine.remote.example/muse-web/login/login-r1?x=1")
  } finally {
    globalThis.fetch = realFetch
  }
})
