import { test } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import net from "node:net"
import { AuthError, GenerationError, Muse, QuotaError } from "../engine/muse.mjs"
import { createServer } from "../engine/server.mjs"
import { MuseWebPlugin } from "../index.mjs"
import { MuseWebConnectorPlugin } from "../connector/index.mjs"

test("usage timestamps and stale readings reach both plugin editions", async () => {
  const muse = new Muse({})
  let ready = true
  muse.state = () => ({ ready })
  const reading = { at: Date.now(), windows: [{ name: "week", used: 7 }] }
  muse.usage.set("a1", reading)
  await withServer({ muse }, async ({ port }) => {
    for (const factory of [MuseWebPlugin, MuseWebConnectorPlugin]) {
      const hooks = await factory({}, { engine: `http://127.0.0.1:${port}`, key: "k" })
      const read = () => hooks.auth.usage(async () => ({ type: "api", key: "a1" }))
      ready = true
      reading.at = Date.now()
      const fresh = await read()
      assert.equal(fresh.asOf, new Date(reading.at).toISOString())
      assert.equal(fresh.stale, false)
      muse.usageFailed.set("a1", Date.now())
      assert.equal((await read()).stale, true)
      muse.usageFailed.clear()
      ready = false
      assert.equal((await read()).stale, true)
      ready = true
      reading.at -= 31 * 60_000
      assert.equal((await read()).stale, true)
    }
  })
})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
    s.on("error", reject)
  })
}

function makeStore(account = { id: "a1", cookies: { hatch_sess: "ok" }, cookies_exp: {}, generation: 1 }) {
  const accounts = new Map([[account.id, account]])
  return {
    get: (id) => accounts.get(id) || null,
    count: () => accounts.size,
    handles: () => [...accounts.keys()],
    update: (id, cookies, exp, vm, gen) => {
      const cur = accounts.get(id)
      if (!cur || (gen != null && cur.generation !== gen)) return false
      cur.cookies = cookies
      cur.cookies_exp = exp
      return true
    },
  }
}

async function withServer(opts, fn) {
  const port = await freePort()
  const store = opts.store || makeStore()
  const server = createServer({
    key: "k",
    port,
    store,
    logins: { start: () => "login-1", status: () => null },
    readUsage: async () => null,
    ...opts,
  })
  await new Promise((r) => server.listen(port, "127.0.0.1", r))
  const call = (pathname, { method = "POST", body, headers = {} } = {}) =>
    fetch(`http://127.0.0.1:${port}${pathname}`, {
      method,
      headers: {
        authorization: "Bearer k",
        "x-muse-account": "a1",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  try {
    await fn({ port, call, store })
  } finally {
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
}

function mockMuse(overrides = {}) {
  return {
    site: "https://muse.ai",
    fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }),
    usageOf: () => null,
    state: () => ({ ready: true }),
    closeTab: async () => {},
    pushCookies: async () => {},
    hasThread: () => false,
    async *chat() { yield "hello" },
    ...overrides,
  }
}

test("chat rejects unsupported n values and allows n=1 or omitted", async () => {
  await withServer({ muse: mockMuse() }, async ({ call }) => {
    for (const n of [2, 0, 1.5, -1, "1"]) {
      const res = await call("/v1/chat/completions", {
        body: { messages: [{ role: "user", content: "hi" }], stream: false, n },
      })
      assert.equal(res.status, 400, `expected 400 for n=${JSON.stringify(n)}`)
      const data = await res.json()
      assert.equal(data.error.code, "unsupported_parameter")
    }

    for (const n of [1, undefined]) {
      const body = { messages: [{ role: "user", content: "hi" }], stream: false }
      if (n !== undefined) body.n = n
      const res = await call("/v1/chat/completions", { body })
      assert.equal(res.status, 200, `expected 200 for n=${JSON.stringify(n)}`)
      const data = await res.json()
      assert.equal(data.choices[0].message.content, "hello")
    }
  })
})

test("chat rejects structured response_format and allows text or omitted", async () => {
  await withServer({ muse: mockMuse() }, async ({ call }) => {
    for (const response_format of [{ type: "json_object" }, { type: "json_schema", json_schema: { name: "x" } }]) {
      const res = await call("/v1/chat/completions", {
        body: { messages: [{ role: "user", content: "hi" }], stream: false, response_format },
      })
      assert.equal(res.status, 400, `expected 400 for ${response_format.type}`)
      const data = await res.json()
      assert.equal(data.error.code, "unsupported_parameter")
    }

    for (const response_format of [{ type: "text" }, undefined]) {
      const body = { messages: [{ role: "user", content: "hi" }], stream: false }
      if (response_format !== undefined) body.response_format = response_format
      const res = await call("/v1/chat/completions", { body })
      assert.equal(res.status, 200)
      const data = await res.json()
      assert.equal(data.choices[0].message.content, "hello")
    }
  })
})

test("SSE keep-alive comment frame is emitted during slow streaming and cleaned up", async () => {
  const muse = mockMuse({
    async *chat() {
      yield "part1"
      await sleep(160)
      yield "part2"
    },
  })
  await withServer({ muse, heartbeatMs: 40 }, async ({ call }) => {
    const res = await call("/v1/chat/completions", {
      body: { messages: [{ role: "user", content: "hi" }], stream: true },
    })
    assert.equal(res.status, 200)
    const raw = await res.text()
    assert.match(raw, /: keep-alive\n\n/, `expected keep-alive comment in SSE output, got:\n${raw}`)
    assert.match(raw, /"content":"part1"/)
    assert.match(raw, /"content":"part2"/)
    assert.match(raw, /data: \[DONE\]\n\n/)
  })
})

test("opt-in wait heartbeat emits reasoning_content while default preserves HTTP 503/429 before first token", async () => {
  let mode = "slow"
  const muse = mockMuse({
    async *chat() {
      if (mode === "slow") {
        await sleep(140)
        yield "finally"
      } else if (mode === "gen_err") {
        await sleep(20)
        throw new GenerationError("等待助手首字响应超时")
      } else if (mode === "quota") {
        await sleep(20)
        throw new QuotaError("额度用完")
      }
    },
  })

  await withServer({ muse, waitHeartbeat: false, waitHeartbeatMs: 40, heartbeatMs: 1000 }, async ({ call }) => {
    // Opt-in header emits reasoning_content while waiting
    mode = "slow"
    const resOptIn = await call("/v1/chat/completions", {
      headers: { "x-muse-wait-heartbeat": "1" },
      body: { messages: [{ role: "user", content: "hi" }], stream: true },
    })
    assert.equal(resOptIn.status, 200)
    const raw = await resOptIn.text()
    const chunks = raw
      .split("\n\n")
      .filter((line) => line.startsWith("data: ") && !line.endsWith("[DONE]"))
      .map((line) => JSON.parse(line.slice(6)))
    assert.ok(chunks.some((c) => c.choices[0].delta.reasoning_content?.includes("等待 muse.ai 响应中")), `expected reasoning_content wait chunk in:\n${raw}`)
    assert.ok(chunks.some((c) => c.choices[0].delta.content === "finally"))

    // Default (off) still returns real HTTP 503 and 429 before first token
    mode = "gen_err"
    const res503 = await call("/v1/chat/completions", {
      body: { messages: [{ role: "user", content: "hi" }], stream: true },
    })
    assert.equal(res503.status, 503)

    mode = "quota"
    const res429 = await call("/v1/chat/completions", {
      body: { messages: [{ role: "user", content: "hi" }], stream: true },
    })
    assert.equal(res429.status, 429)
  })
})

test("Muse.renewCookies deduplicates concurrent calls via a.renewing single-flight", async () => {
  let calls = 0
  let release
  const gate = new Promise((r) => { release = r })
  const fetchImpl = async (url) => {
    if (String(url).includes("/api/session")) {
      calls++
      await gate
      return new Response(JSON.stringify({ status: "assigned", vm_id: "vm-1", vm_state: "RUNNING" }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "set-cookie": "hatch_sess=renewed; Path=/; Max-Age=3600",
        },
      })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  const muse = new Muse({ site: "https://muse.ai", fetchImpl, onCookies: () => {} })
  const account = { id: "a1", cookies: { hatch_sess: "old" }, cookies_exp: {}, generation: 1 }
  const a = muse.acct(account.id)
  const p1 = muse.renewCookies(account, a, null, account.cookies, account.cookies_exp, { wakeVm: false })
  const p2 = muse.renewCookies(account, a, null, account.cookies, account.cookies_exp, { wakeVm: false })
  assert.equal(p1, p2, "concurrent renewCookies calls must return the same in-flight promise")
  assert.equal(a.renewing, p1)
  release()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(calls, 1, "should only fetch /api/session once")
  assert.equal(r1.cookies.hatch_sess, "renewed")
  assert.equal(r2.cookies.hatch_sess, "renewed")
  assert.ok(a.lastRenew > 0, "happy path should update a.lastRenew")
  assert.equal(a.renewing, null, "a.renewing must be cleared in finally")
})

test("Muse.readUsage sets asOf ISO timestamp and stale flag on fresh vs cached fallback", async () => {
  const muse = new Muse({})
  muse.started = Promise.resolve()
  muse.accounts.set("a1", { contextId: "ctx1", tabs: new Map() })

  let failNext = false
  muse.openUsage = async () => {
    if (failNext) throw new GenerationError("boom")
    return [{ label: "每周", text: "12%", pct: 12 }]
  }

  const fresh = await muse.readUsage({ id: "a1" })
  assert.equal(fresh.stale, false)
  assert.equal(typeof fresh.asOf, "string")
  assert.equal(Number.isNaN(Date.parse(fresh.asOf)), false)
  assert.equal(fresh.asOf, new Date(fresh.at).toISOString())
  assert.ok(Array.isArray(fresh.windows))

  // Cached hit within maxAgeMs -> stale: false
  const cachedFresh = await muse.readUsage({ id: "a1" }, { maxAgeMs: 60_000 })
  assert.equal(cachedFresh.stale, false)
  assert.equal(cachedFresh.asOf, fresh.asOf)

  // Fresh read fails with cached reading -> stale fallback (stale: true)
  failNext = true
  const fallbackOnErr = await muse.readUsage({ id: "a1" })
  assert.equal(fallbackOnErr.stale, true)
  assert.equal(fallbackOnErr.asOf, fresh.asOf)

  // Cooldown period after failure -> stale fallback (stale: true)
  const fallbackOnCooldown = await muse.readUsage({ id: "a1" })
  assert.equal(fallbackOnCooldown.stale, true)
  assert.equal(fallbackOnCooldown.asOf, fresh.asOf)
})

test("onActivity is skipped for GET /v1/health and POST /v1/session/refresh, called for user routes", async () => {
  const activities = []
  const muse = mockMuse({
    fetchImpl: async (url) => {
      if (String(url).includes("/api/session")) {
        return new Response(JSON.stringify({ status: "assigned", vm_id: "vm-1", vm_state: "RUNNING" }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "set-cookie": "hatch_sess=refreshed; Path=/; Max-Age=3600",
          },
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
  })
  await withServer({ muse, onActivity: (p) => activities.push(p) }, async ({ call }) => {
    const h = await call("/v1/health", { method: "GET" })
    assert.equal(h.status, 200)
    const r = await call("/v1/session/refresh", { method: "POST" })
    assert.equal(r.status, 200)
    assert.deepEqual(activities, [], "health and session refresh must not trigger onActivity")

    const u = await call("/v1/usage", { method: "GET" })
    assert.equal(u.status, 200)
    assert.ok(activities.includes("/v1/usage"), "user-facing /v1/usage must trigger onActivity")

    const c = await call("/v1/chat/completions", {
      body: { messages: [{ role: "user", content: "hi" }], stream: false },
    })
    assert.equal(c.status, 200)
    assert.ok(activities.includes("/v1/chat/completions"), "user-facing chat must trigger onActivity")
  })
})

test("checkHost accepts 127.0.0.2 and configured allowedHosts while rejecting unlisted hosts", async () => {
  await withServer({ allowedHosts: "engine.example, proxy.internal:8443" }, async ({ port }) => {
    const reqHost = (host) => new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: "/v1/health", headers: { host } }, (res) => {
        let body = ""
        res.on("data", (c) => { body += c })
        res.on("end", () => resolve({ status: res.statusCode, body }))
      })
      req.on("error", reject)
      req.end()
    })
    assert.equal((await reqHost("127.0.0.2:18611")).status, 200)
    assert.equal((await reqHost("engine.example")).status, 200)
    assert.equal((await reqHost("proxy.internal:8443")).status, 200)
    assert.equal((await reqHost("evil.example")).status, 421)
  })
})

test("waitHeartbeat emits SSE error frame + [DONE] on post-header AuthError and 422 tool_call_not_parsed", async () => {
  const museAuthFail = mockMuse({
    async *chat() {
      await sleep(80)
      throw new AuthError("session expired")
    },
  })
  await withServer({ muse: museAuthFail, waitHeartbeatMs: 30, waitHeartbeat: true }, async ({ call }) => {
    const res = await call("/v1/chat/completions", {
      body: { messages: [{ role: "user", content: "hi" }], stream: true },
    })
    assert.equal(res.status, 200)
    const body = await res.text()
    assert.match(body, /"reasoning_content"/)
    assert.match(body, /"code":"session_expired"/)
    assert.match(body, /data: \[DONE\]/)
  })

  const museNoTool = mockMuse({
    async *chat() {
      await sleep(80)
      yield "just prose without a tool call"
    },
  })
  await withServer({ muse: museNoTool, waitHeartbeatMs: 30, waitHeartbeat: true }, async ({ call }) => {
    const res = await call("/v1/chat/completions", {
      body: {
        messages: [{ role: "user", content: "run it" }],
        stream: true,
        tool_choice: "required",
        tools: [{ type: "function", function: { name: "bash", parameters: { type: "object" } } }],
      },
    })
    assert.equal(res.status, 200)
    const body = await res.text()
    assert.match(body, /"code":"tool_call_not_parsed"/)
    assert.match(body, /data: \[DONE\]/)
  })
})

test("stripMuseArtifacts does not corrupt markers inside nested triple backticks of tool_call arguments", async () => {
  const rawReply = 'prefix [[hatch_widget:{"a":1}]]\n```tool_call\n{"name":"write_file","arguments":{"content":"```md\\n<message_break/>[[hatch_widget:{\\"b\\":2}]]\\n```\\nafter"}}\n```\n<message_break/>suffix'
  const muse = mockMuse({
    async *chat(_acct, _prompt, { timing }) {
      timing.text = rawReply
      yield rawReply
    },
  })
  await withServer({ muse }, async ({ call }) => {
    const res = await call("/v1/chat/completions", {
      body: {
        messages: [{ role: "user", content: "write" }],
        stream: false,
        tools: [{ type: "function", function: { name: "write_file", parameters: { type: "object" } } }],
      },
    })
    assert.equal(res.status, 200)
    const json = await res.json()
    const msg = json.choices[0].message
    assert.equal(msg.tool_calls.length, 1)
    const args = JSON.parse(msg.tool_calls[0].function.arguments)
    assert.match(args.content, /<message_break\/>/)
    assert.match(args.content, /\[\[hatch_widget:/)
    assert.doesNotMatch(msg.content, /hatch_widget/)
    assert.doesNotMatch(msg.content, /<message_break\/>/)
  })
})

test("Muse.keepAlive persists rotated cookies on AuthError and marks account dead", async () => {
  const saved = []
  const fetchImpl = async () => new Response("{}", {
    status: 401,
    headers: { "set-cookie": "hatch_sess=rotated-on-401; Path=/; Max-Age=3600" },
  })
  const muse = new Muse({
    site: "https://muse.ai",
    fetchImpl,
    onCookies: (id, cookies, exp, vm, gen) => saved.push({ id, cookies, exp, vm, gen }),
  })
  const account = { id: "a1", cookies: { hatch_sess: "old" }, cookies_exp: {}, generation: 3 }
  await assert.rejects(() => muse.keepAlive(account), AuthError)
  assert.equal(saved.length, 1)
  assert.equal(saved[0].cookies.hatch_sess, "rotated-on-401")
  assert.equal(saved[0].gen, 3)
  assert.equal(muse.acct("a1").dead, true)
})
