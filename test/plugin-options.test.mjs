import assert from "node:assert/strict"
import childProcess from "node:child_process"
import { EventEmitter, once } from "node:events"
import { mkdtempSync } from "node:fs"
import { rm } from "node:fs/promises"
import http from "node:http"
import { syncBuiltinESMExports } from "node:module"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { VERSION } from "../engine/version.mjs"
import { buildEngineEnv } from "../engine/net.mjs"
import { MuseWebPlugin } from "../index.mjs"
import { MuseWebConnectorPlugin } from "../connector/index.mjs"

function startCaptureServer() {
  const seen = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      })
      const payload = JSON.stringify({ id: "cmpl-1", object: "chat.completion", choices: [] })
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) })
      res.end(payload)
    })
  })
  return {
    seen,
    async listen() {
      server.listen(0, "127.0.0.1")
      await once(server, "listening")
      const addr = server.address()
      return `http://127.0.0.1:${addr.port}`
    },
    async close() {
      server.close()
      await once(server, "close").catch(() => {})
    },
  }
}

function assertSwitchSchema(option, expectedKey) {
  assert.equal(option.key, expectedKey)
  assert.equal(typeof option.label, "string")
  assert.ok(option.label.length > 0)
  assert.equal(typeof option.description, "string")
  assert.ok(option.description.length > 0)
  assert.equal(option.default, false)
  assert.equal(typeof option.labels?.zh, "string")
  assert.ok(option.labels.zh.length > 0)
  assert.equal(typeof option.descriptions?.zh, "string")
  assert.ok(option.descriptions.zh.length > 0)
}

function makeFakeChild() {
  const child = new EventEmitter()
  child.unref = () => {}
  return child
}

test("auth.options metadata matches Magpie's switch contract", async () => {
  const full = await MuseWebPlugin({}, { engine: "http://127.0.0.1:18611", key: "k" })
  assert.ok(Array.isArray(full.auth.options))
  assert.deepEqual(
    full.auth.options.map((o) => o.key),
    ["wait_heartbeat", "visible_browser"],
  )
  assertSwitchSchema(full.auth.options[0], "wait_heartbeat")
  assertSwitchSchema(full.auth.options[1], "visible_browser")

  const connector = await MuseWebConnectorPlugin({}, { engine: "http://127.0.0.1:18611", key: "k" })
  assert.ok(Array.isArray(connector.auth.options))
  assert.deepEqual(
    connector.auth.options.map((o) => o.key),
    ["wait_heartbeat"],
  )
  assertSwitchSchema(connector.auth.options[0], "wait_heartbeat")
})

for (const [name, loadPlugin] of [
  ["full plugin", MuseWebPlugin],
  ["connector plugin", MuseWebConnectorPlugin],
]) {
  test(`${name}: wait_heartbeat option controls x-muse-wait-heartbeat header`, async () => {
    const cap = startCaptureServer()
    const base = await cap.listen()
    const getAuth = async () => ({ type: "api", key: "muse-acct-1" })
    try {
      // Default: omitted
      const off = await loadPlugin({}, { engine: base, key: "secret" })
      const offLoader = await off.auth.loader(getAuth)
      await offLoader.fetch(`${base}/v1/chat/completions`, { method: "POST", body: "{}" })
      assert.equal(cap.seen.at(-1).headers["x-muse-wait-heartbeat"], undefined)
      assert.equal(cap.seen.at(-1).headers.authorization, "Bearer secret")
      assert.equal(cap.seen.at(-1).headers["x-muse-account"], "muse-acct-1")

      // Enabled via static options arg
      const staticOn = await loadPlugin({}, { engine: base, key: "secret", wait_heartbeat: true })
      const staticLoader = await staticOn.auth.loader(getAuth)
      await staticLoader.fetch(`${base}/v1/chat/completions`, { method: "POST", body: "{}" })
      assert.equal(cap.seen.at(-1).headers["x-muse-wait-heartbeat"], "1")

      // Live toggle via input.magpie.option(provider, key) overrides static option
      let liveValue = false
      const calls = []
      const live = await loadPlugin(
        {
          magpie: {
            option(provider, key) {
              calls.push([provider, key])
              return key === "wait_heartbeat" ? liveValue : undefined
            },
          },
        },
        { engine: base, key: "secret", wait_heartbeat: true },
      )
      const liveLoader = await live.auth.loader(getAuth)
      await liveLoader.fetch(`${base}/v1/chat/completions`, { method: "POST", body: "{}" })
      assert.equal(cap.seen.at(-1).headers["x-muse-wait-heartbeat"], undefined)
      assert.deepEqual(calls.at(-1), ["muse-web", "wait_heartbeat"])

      liveValue = true
      await liveLoader.fetch(`${base}/v1/chat/completions`, { method: "POST", body: "{}" })
      assert.equal(cap.seen.at(-1).headers["x-muse-wait-heartbeat"], "1")

      liveValue = false
      await liveLoader.fetch(`${base}/v1/chat/completions`, { method: "POST", body: "{}" })
      assert.equal(cap.seen.at(-1).headers["x-muse-wait-heartbeat"], undefined)

      // Throwing input.magpie.option falls back cleanly to options arg
      const fallback = await loadPlugin(
        {
          magpie: {
            option() {
              throw new Error("boom")
            },
          },
        },
        { engine: base, key: "secret", wait_heartbeat: true },
      )
      const fallbackLoader = await fallback.auth.loader(getAuth)
      await fallbackLoader.fetch(`${base}/v1/chat/completions`, { method: "POST", body: "{}" })
      assert.equal(cap.seen.at(-1).headers["x-muse-wait-heartbeat"], "1")
    } finally {
      await cap.close()
    }
  })
}

test("full plugin: buildEngineEnv applies visible_browser and MUSE_WEB_PROXY=DIRECT cleanly", () => {
  const envDefault = buildEngineEnv({})
  assert.equal(envDefault.MUSE_WEB_BROWSER, undefined)
  assert.equal(envDefault.NODE_USE_ENV_PROXY, "1")
  assert.match(envDefault.NO_PROXY, /127\.0\.0\.1/)

  const envVisible = buildEngineEnv({}, { visible: true })
  assert.equal(envVisible.MUSE_WEB_BROWSER, "show")

  const envExplicit = buildEngineEnv({ MUSE_WEB_BROWSER: "headless" }, { visible: true })
  assert.equal(envExplicit.MUSE_WEB_BROWSER, "headless")

  const envDirect = buildEngineEnv({ MUSE_WEB_PROXY: "DIRECT", NODE_USE_ENV_PROXY: "1" })
  assert.equal(envDirect.NODE_USE_ENV_PROXY, undefined)
})

test("full plugin: visible_browser sets MUSE_WEB_BROWSER=show without overriding explicit env", { skip: typeof globalThis.Bun !== "undefined" ? "Bun does not live-patch static ESM child_process bindings via syncBuiltinESMExports" : false }, async () => {
  const prevEngine = process.env.MUSE_WEB_ENGINE
  const prevHome = process.env.MUSE_WEB_HOME
  const prevPort = process.env.MUSE_WEB_ENGINE_PORT
  const prevBrowser = process.env.MUSE_WEB_BROWSER
  const originalSpawn = childProcess.spawn
  const home = mkdtempSync(path.join(os.tmpdir(), "muse-opt-"))

  let healthy = false
  const server = http.createServer((req, res) => {
    if (req.url === "/v1/health" && healthy) {
      const payload = JSON.stringify({ engine: "muse-web", version: VERSION, accounts: 0 })
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) })
      res.end(payload)
      return
    }
    res.writeHead(503)
    res.end()
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const port = server.address().port

  const spawnedEnvs = []
  childProcess.spawn = (_cmd, _args, opts) => {
    spawnedEnvs.push(opts?.env ?? {})
    healthy = true
    return makeFakeChild()
  }
  syncBuiltinESMExports()

  async function runCase({ envBrowser, input, options }) {
    healthy = false
    const beforeCount = spawnedEnvs.length
    if (envBrowser === undefined) delete process.env.MUSE_WEB_BROWSER
    else process.env.MUSE_WEB_BROWSER = envBrowser
    const plugin = await MuseWebPlugin(input, options)
    // Trigger ensureEngine and wait until spawn fires + health check completes
    await plugin.auth.usage(async () => ({ type: "api", key: "muse-1" }))
    assert.equal(spawnedEnvs.length, beforeCount + 1)
    return spawnedEnvs.at(-1)
  }

  try {
    delete process.env.MUSE_WEB_ENGINE
    process.env.MUSE_WEB_HOME = home
    process.env.MUSE_WEB_ENGINE_PORT = String(port)

    const envDefault = await runCase({ envBrowser: undefined, input: {}, options: {} })
    assert.equal(envDefault.MUSE_WEB_BROWSER, undefined)

    const envStaticOn = await runCase({ envBrowser: undefined, input: {}, options: { visible_browser: true } })
    assert.equal(envStaticOn.MUSE_WEB_BROWSER, "show")

    const envLiveOn = await runCase({
      envBrowser: undefined,
      input: {
        magpie: {
          option: (provider, key) => (provider === "muse-web" && key === "visible_browser" ? true : undefined),
        },
      },
      options: {},
    })
    assert.equal(envLiveOn.MUSE_WEB_BROWSER, "show")

    const envExplicit = await runCase({ envBrowser: "headless", input: {}, options: { visible_browser: true } })
    assert.equal(envExplicit.MUSE_WEB_BROWSER, "headless")
  } finally {
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
    server.close()
    await once(server, "close").catch(() => {})
    if (prevEngine === undefined) delete process.env.MUSE_WEB_ENGINE
    else process.env.MUSE_WEB_ENGINE = prevEngine
    if (prevHome === undefined) delete process.env.MUSE_WEB_HOME
    else process.env.MUSE_WEB_HOME = prevHome
    if (prevPort === undefined) delete process.env.MUSE_WEB_ENGINE_PORT
    else process.env.MUSE_WEB_ENGINE_PORT = prevPort
    if (prevBrowser === undefined) delete process.env.MUSE_WEB_BROWSER
    else process.env.MUSE_WEB_BROWSER = prevBrowser
    await rm(home, { recursive: true, force: true })
  }
})
