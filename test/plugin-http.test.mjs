// The plugin's own calls to the engine must not reuse keep-alive sockets: Bun's fetch can hang
// on a half-open pooled socket (oven-sh/bun#31894). That made adding a second account fail with
// "muse-web 引擎没有启动" while an engine was serving on the port. A loopback connection per call
// is cheap, so every call asks for Connection: close.
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { rm } from "node:fs/promises"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { VERSION } from "../engine/version.mjs"
import { MuseWebPlugin } from "../index.mjs"

test("the plugin closes every connection it makes to the engine", async () => {
  const seen = []
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, connection: req.headers.connection })
    if (req.url === "/v1/health") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true, engine: "muse-web", version: VERSION, accounts: 0 }))
    } else if (req.url === "/v1/usage") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ plan: "free", windows: [] }))
    } else if (req.url === "/v1/session/refresh") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ expires: Date.now() + 60_000 }))
    } else if (req.url === "/v1/login") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ id: "login-http", url: `http://127.0.0.1:${port}/login/login-http` }))
    } else {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.end("data: [DONE]\n\n")
    }
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const port = server.address().port
  const home = mkdtempSync(path.join(os.tmpdir(), "mw-http-"))
  const saved = {
    home: process.env.MUSE_WEB_HOME,
    port: process.env.MUSE_WEB_ENGINE_PORT,
    engine: process.env.MUSE_WEB_ENGINE,
    key: process.env.MUSE_WEB_ENGINE_KEY,
  }
  delete process.env.MUSE_WEB_ENGINE
  delete process.env.MUSE_WEB_ENGINE_KEY
  Object.assign(process.env, { MUSE_WEB_HOME: home, MUSE_WEB_ENGINE_PORT: String(port) })
  try {
    const hooks = await MuseWebPlugin({}, {})
    const auth = async () => ({ type: "oauth", refresh: "muse-test", access: "muse-test", expires: Date.now() + 60_000 })

    const usage = await hooks.auth.usage(auth)
    assert.equal(usage.signIn, "kept")

    const refreshed = await hooks.auth.refresh(await auth())
    assert.ok(refreshed.expires > Date.now())

    const login = await hooks.auth.methods[0].authorize()
    assert.match(login.url, /\/login\/login-http$/)

    // The chat loader streams from the engine too: one call, closed when it ends.
    const loaded = await hooks.auth.loader(auth)
    const streamed = await loaded.fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-muse-session": "http-1" },
      body: "{}",
    })
    assert.equal(streamed.status, 200)
    assert.match(await streamed.text(), /\[DONE\]/)

    assert.ok(seen.some((r) => r.url === "/v1/health"), "the plugin probed the engine")
    assert.ok(seen.some((r) => r.url === "/v1/usage"), "the plugin called usage")
    assert.ok(seen.some((r) => r.url === "/v1/session/refresh"), "the plugin refreshed the session")
    assert.ok(seen.some((r) => r.url === "/v1/login"), "the plugin started login")
    assert.ok(seen.some((r) => r.url === "/v1/chat/completions"), "the plugin streamed a chat")
    for (const r of seen) assert.equal(r.connection, "close", `${r.url} found reuse of a keep-alive connection`)
  } finally {
    await new Promise((r) => server.close(r))
    for (const [name, key] of [["MUSE_WEB_HOME", "home"], ["MUSE_WEB_ENGINE_PORT", "port"], ["MUSE_WEB_ENGINE", "engine"], ["MUSE_WEB_ENGINE_KEY", "key"]]) {
      if (saved[key] === undefined) delete process.env[name]
      else process.env[name] = saved[key]
    }
    await rm(home, { recursive: true, force: true })
  }
})
