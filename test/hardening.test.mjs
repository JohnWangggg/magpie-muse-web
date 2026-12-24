import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { browserArgs, browserCandidates, isAllowedBrowser, stopBrowser, sweepProfiles } from "../engine/browser.mjs"
import { CDP, CDPError, httpJSON } from "../engine/cdp.mjs"
import { Logins } from "../engine/login.mjs"
import { appBundle } from "../engine/macos-app.mjs"
import { parseScutil, proxiedFetch, shouldBypassProxy, withLoopbackNoProxy } from "../engine/net.mjs"
import { engineKey, writePrivate } from "../engine/paths.mjs"
import { Store } from "../engine/store.mjs"
import { Muse } from "../engine/muse.mjs"

test("host-only cookies keep their secure URL without invalidating the session batch", async () => {
  const batches = []
  const browser = { send: async (_, { cookies }) => batches.push(cookies) }
  const fixture = { regular: "a", "__Host-demo": "b", "__Secure-demo": "c" }
  await new Muse({ site: "https://example.org" }).setCookies(browser, "test", fixture, {})
  const [ordinary, host, secure] = batches[0]
  assert.equal(ordinary.domain, ".example.org")
  assert.equal(host.url, "https://example.org/")
  assert.ok(!("domain" in host) && host.secure && host.path === "/")
  assert.equal(secure.secure, true)
  await new Muse({ site: "http://localhost" }).setCookies(browser, "test", fixture, {})
  assert.deepEqual(batches[1].map(c => c.name), ["regular"])
})

function makeFakeWS() {
  const listeners = new Map()
  return {
    closed: false,
    sent: [],
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(fn)
    },
    send(data) {
      this.sent.push(data)
    },
    close() {
      this.closed = true
      for (const fn of listeners.get("close") || []) fn()
    },
    emit(type, ev) {
      for (const fn of listeners.get(type) || []) fn(ev)
    },
  }
}

test("net: withLoopbackNoProxy merges, deduplicates, and preserves existing entries", () => {
  const input = { NO_PROXY: "foo.local, LOCALHOST", no_proxy: "bar.local,foo.local" }
  const out = withLoopbackNoProxy(input)
  assert.equal(input.NO_PROXY, "foo.local, LOCALHOST")
  assert.equal(out.NO_PROXY, out.no_proxy)
  const parts = out.NO_PROXY.split(",")
  assert.deepEqual(parts, ["foo.local", "LOCALHOST", "bar.local", "127.0.0.1", "::1", "[::1]"])
})

test("net: shouldBypassProxy handles loopback, suffix, wildcard, ports, and invalid URLs", () => {
  assert.equal(shouldBypassProxy("http://127.0.0.1:8080/a", {}), true)
  assert.equal(shouldBypassProxy("http://localhost:3000", {}), true)
  assert.equal(shouldBypassProxy("http://[::1]:18611/v1", {}), true)
  assert.equal(shouldBypassProxy("ws://127.0.0.1:9222/devtools/browser/1", {}), true)
  assert.equal(shouldBypassProxy("https://muse.ai/chat", {}), false)
  assert.equal(shouldBypassProxy("not-a-url", { NO_PROXY: "*" }), false)

  assert.equal(shouldBypassProxy("https://muse.ai/chat", { NO_PROXY: "*" }), true)
  assert.equal(shouldBypassProxy("https://api.example.com", { no_proxy: "example.com" }), true)
  assert.equal(shouldBypassProxy("https://api.example.com", { NO_PROXY: ".example.com" }), true)
  assert.equal(shouldBypassProxy("https://api.example.com", { NO_PROXY: "*.example.com" }), true)
  assert.equal(shouldBypassProxy("https://notexample.com", { NO_PROXY: "example.com" }), false)

  assert.equal(shouldBypassProxy("https://example.com:8443/x", { NO_PROXY: "example.com:8443" }), true)
  assert.equal(shouldBypassProxy("https://example.com/x", { NO_PROXY: "example.com:8443" }), false)
  assert.equal(shouldBypassProxy("https://example.com/x", { NO_PROXY: "example.com:443" }), true)
})

test("net: parseScutil wraps IPv6 proxy hosts in brackets", () => {
  assert.equal(parseScutil("HTTPSEnable : 1\nHTTPSProxy : ::1\nHTTPSPort : 7890"), "http://[::1]:7890")
  assert.equal(parseScutil("HTTPEnable : 1\nHTTPProxy : 2001:db8::1\nHTTPPort : 8080"), "http://[2001:db8::1]:8080")
  assert.equal(parseScutil("SOCKSEnable : 1\nSOCKSProxy : ::1\nSOCKSPort : 1080"), "socks5://[::1]:1080")
  assert.equal(parseScutil("HTTPEnable : 1\nHTTPProxy : [::1]\nHTTPPort : 8080"), "http://[::1]:8080")
})

test("net: proxiedFetch bypasses proxy on loopback/NO_PROXY under Bun", async () => {
  const calls = []
  const fakeBase = async (url, init) => {
    calls.push({ url, init })
    return { ok: true }
  }
  const f = proxiedFetch("http://proxy.local:8080", { NO_PROXY: "internal.test" }, fakeBase, { isBun: true })
  await f("http://127.0.0.1:18611/health", { method: "GET" })
  await f("https://api.internal.test/v1", { method: "GET" })
  await f("https://muse.ai/chat", { method: "POST" })
  assert.equal("proxy" in calls[0].init, false)
  assert.equal("proxy" in calls[1].init, false)
  assert.equal(calls[2].init.proxy, "http://proxy.local:8080")

  // Legacy 2-arg form proxiedFetch(proxy, base)
  if (typeof globalThis.Bun !== "undefined") {
    const legacyCalls = []
    const fLegacy = proxiedFetch("http://proxy.local:8080", async (url, init) => { legacyCalls.push({ url, init }) })
    await fLegacy("https://muse.ai/x")
    assert.equal(legacyCalls[0].init.proxy, "http://proxy.local:8080")
  } else {
    const fNode = proxiedFetch("http://proxy.local:8080", { NO_PROXY: "internal.test" }, fakeBase, { isBun: false })
    assert.equal(fNode, fakeBase)
  }
})

test("browser: browserArgs omits <-loopback> and --remote-allow-origins=*", () => {
  const args = browserArgs({ port: 9222, profileDir: "/tmp/p", headless: true, proxy: "http://127.0.0.1:7890" })
  assert.equal(args.includes("--proxy-bypass-list=<-loopback>"), false)
  assert.equal(args.includes("--remote-allow-origins=*"), false)
  assert.ok(args.includes("--remote-debugging-address=127.0.0.1"))
})

test("browser: isAllowedBrowser accepts candidates and MUSE_WEB_CHROME only", () => {
  const env = { HOME: "/Users/alice", MUSE_WEB_CHROME: "/opt/custom/chrome" }
  const chrome = browserCandidates("darwin", env)[0]
  const installed = new Set([path.resolve(chrome), path.resolve("/opt/custom/chrome"), path.resolve("/bin/sh")])
  const exists = (p) => installed.has(path.resolve(p))

  assert.equal(isAllowedBrowser(chrome, env, "darwin", exists), true)
  assert.equal(isAllowedBrowser("/opt/custom/chrome", env, "darwin", exists), true)
  assert.equal(isAllowedBrowser("/bin/sh", env, "darwin", exists), false)
  assert.equal(isAllowedBrowser("/Applications/Brave Browser.app/Contents/MacOS/Brave Browser", env, "darwin", exists), false)
  assert.equal(isAllowedBrowser("", env, "darwin", exists), false)

  const winEnv = { PROGRAMFILES: "C:\\Program Files", MUSE_WEB_CHROME: "" }
  const winChrome = browserCandidates("win32", winEnv)[0]
  assert.equal(isAllowedBrowser(winChrome.toLowerCase(), winEnv, "win32", (p) => p.toLowerCase() === winChrome.toLowerCase()), true)
  assert.equal(isAllowedBrowser("C:\\Windows\\System32\\cmd.exe", winEnv, "win32", () => true), false)
})

test("browser: stopBrowser escalates to SIGKILL when child traps SIGTERM", { skip: process.platform === "win32", timeout: 10_000 }, async () => {
  const proc = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);"],
    { stdio: ["ignore", "pipe", "ignore"] },
  )
  await new Promise((resolve) => proc.stdout.once("data", resolve))
  const started = Date.now()
  await stopBrowser(proc)
  const elapsed = Date.now() - started
  assert.ok(proc.exitCode !== null || proc.signalCode !== null, "process should be terminated")
  assert.equal(proc.signalCode, "SIGKILL")
  assert.ok(elapsed >= 1800 && elapsed < 5000, `expected ~2s escalation, got ${elapsed}ms`)
})

test("browser: sweepProfiles skips win32", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "mw-win-sweep-"))
  const runDir = path.join(root, "run-123")
  mkdirSync(runDir, { recursive: true })
  try {
    await sweepProfiles(root, "win32")
    assert.equal(existsSync(runDir), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("cdp: synchronous ws.send throw rejects and cleans up pending", async () => {
  const ws = makeFakeWS()
  ws.send = () => { throw new Error("boom") }
  const cdp = new CDP(ws, 5000)
  await assert.rejects(cdp.send("Browser.getVersion"), /boom/)
  assert.equal(cdp.pending.size, 0)
})

test("cdp: close() drains pending promises and fires onClose once", async () => {
  const ws = makeFakeWS()
  const cdp = new CDP(ws, 5000)
  let closedCount = 0
  cdp.onClose(() => { closedCount++ })
  const p = cdp.send("Runtime.evaluate", { expression: "1" })
  cdp.close()
  cdp.close()
  await assert.rejects(p, (err) => err instanceof CDPError && /connection closed/.test(err.message))
  assert.equal(cdp.pending.size, 0)
  assert.equal(closedCount, 1)
})

test("cdp: httpJSON throws on non-2xx status", async () => {
  const srv = http.createServer((req, res) => {
    res.statusCode = 500
    res.end("server error")
  })
  await new Promise((r) => srv.listen(0, "127.0.0.1", r))
  const port = srv.address().port
  try {
    await assert.rejects(httpJSON(`http://127.0.0.1:${port}/json/version`, 2000), /HTTP 500/)
  } finally {
    srv.close()
  }
})

test("store: corrupt JSON is backed up and recovered cleanly", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "mw-store-corrupt-"))
  const file = path.join(root, "accounts.json")
  writeFileSync(file, "{not valid json")
  try {
    const store = new Store(file)
    assert.equal(store.readOnly, false)
    assert.equal(store.count(), 0)
    const backups = readdirSync(root).filter((n) => n.startsWith("accounts.json.corrupt-"))
    assert.equal(backups.length, 1)
    assert.equal(readFileSync(path.join(root, backups[0]), "utf8"), "{not valid json")
    const added = store.add({ hatch_sess: "abc" }, {}, "alice@example.com", "vm-1")
    assert.equal(added.generation, 1)
    assert.equal(store.count(), 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("store: non-object JSON is also backed up", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "mw-store-arr-"))
  const file = path.join(root, "accounts.json")
  writeFileSync(file, "[]")
  try {
    const store = new Store(file)
    assert.equal(store.readOnly, false)
    assert.equal(store.count(), 0)
    assert.equal(readdirSync(root).filter((n) => n.startsWith("accounts.json.corrupt-")).length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("store: readOnly is set when corrupt file backup fails", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "mw-store-ro-"))
  const file = path.join(root, "accounts.json")
  writeFileSync(file, "{broken")
  chmodSync(root, 0o500)
  try {
    const store = new Store(file)
    assert.equal(store.readOnly, true)
    assert.equal(store.count(), 0)
    store.add({ hatch_sess: "x" }, {}, "alice@example.com", "vm-1")
    assert.equal(readFileSync(file, "utf8"), "{broken")
  } finally {
    chmodSync(root, 0o700)
    rmSync(root, { recursive: true, force: true })
  }
})

test("store: generation blocks stale updates and email reuse preserves handle", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "mw-store-gen-"))
  const file = path.join(root, "accounts.json")
  try {
    const store = new Store(file)
    const first = store.add({ hatch_sess: "c1" }, {}, "Alice@Example.com", "vm-1")
    assert.equal(first.generation, 1)
    assert.equal(store.get(first.handle).generation, 1)

    // Email match when VM rotated renews same handle and bumps generation
    const renewed = store.add({ hatch_sess: "c2" }, {}, "alice@example.com", "vm-2")
    assert.equal(renewed.handle, first.handle)
    assert.equal(renewed.again, true)
    assert.equal(renewed.generation, 2)
    assert.equal(store.count(), 1)

    // Stale generation update is rejected
    assert.equal(store.update(first.handle, { hatch_sess: "stale" }, {}, "vm-2", 1), false)
    assert.equal(store.get(first.handle).cookies.hatch_sess, "c2")

    // Current generation update succeeds
    assert.equal(store.update(first.handle, { hatch_sess: "fresh" }, {}, "vm-2", 2), true)
    assert.equal(store.get(first.handle).cookies.hatch_sess, "fresh")

    // Timestamp labels must never match by label
    const t1 = store.add({ hatch_sess: "t1" }, {}, "muse.ai 2026-12-24 10:00 登录", "vm-t1")
    const t2 = store.add({ hatch_sess: "t2" }, {}, "muse.ai 2026-12-24 10:00 登录", "vm-t2")
    assert.notEqual(t1.handle, t2.handle)
    assert.equal(store.count(), 3)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("login: cleans up profileDir when launchBrowser fails", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "mw-login-clean-"))
  const missing = path.join(root, "no-such-browser")
  // Pass fake browser via default executable so chosen-browser existsSync check is skipped
  const logins = new Logins({ site: "https://muse.ai", executable: missing, dir: root, headless: true, onDone: async () => ({}) })
  try {
    const id = await logins.start()
    const st = logins.status(id)
    assert.equal(st.status, "failed")
    assert.match(st.error, /打不开浏览器/)
    assert.equal(existsSync(path.join(root, id)), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("paths: creates directories with mode 0700 and engineKey file with 0600", { skip: process.platform === "win32" }, () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "mw-paths-"))
  const sub = path.join(root, "secret-dir")
  const dataFile = path.join(sub, "nested", "accounts.json")
  const keyDir = path.join(root, "key-dir")
  const prevUmask = process.umask(0o022)
  try {
    writePrivate(dataFile, "{}\n")
    assert.equal(statSync(path.dirname(dataFile)).mode & 0o777, 0o700)
    assert.equal(statSync(dataFile).mode & 0o777, 0o600)

    const k1 = engineKey(keyDir)
    const k2 = engineKey(keyDir)
    assert.equal(k1, k2)
    assert.equal(statSync(keyDir).mode & 0o777, 0o700)
    assert.equal(statSync(path.join(keyDir, "engine.key")).mode & 0o777, 0o600)
    chmodSync(keyDir, 0o700)
  } finally {
    process.umask(prevUmask)
    rmSync(root, { recursive: true, force: true })
  }
})

test("macos-app: appBundle handles .app and Contents/MacOS in parent directories", () => {
  const chrome = path.normalize("/Users/foo.app.backup/Applications/Google Chrome.app")
  const chromium = path.normalize("/Users/foo.app/Contents/MacOS/Applications/Chromium.app")
  assert.equal(appBundle(path.join(chrome, "Contents", "MacOS", "Google Chrome")), chrome)
  assert.equal(appBundle(path.join(chromium, "Contents", "MacOS", "Chromium")), chromium)
  assert.equal(appBundle(path.normalize("/Users/foo.app/bar/not-an-app/Contents/MacOS/bin")), null)
})
