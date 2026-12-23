import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { browserCandidates, browserOptions, browserStatus, findBrowser, launchBrowser, sweepProfiles } from "../engine/browser.mjs"
import { Muse } from "../engine/muse.mjs"

const executable = findBrowser()

test("sign-in choices list installed browsers once and keep MUSE_WEB_CHROME first", () => {
  const env = {
    PROGRAMFILES: "C:\\Program Files",
    "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
    LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local",
    MUSE_WEB_CHROME: "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  }
  const installed = new Set([
    env.MUSE_WEB_CHROME,
    "C:\\Users\\x\\AppData\\Local\\Chromium\\Application\\chrome.exe",
  ])
  const exists = (file) => installed.has(file)
  const choices = browserOptions(env, "win32", exists)
  assert.deepEqual(choices, [
    { label: "MUSE_WEB_CHROME（Microsoft Edge）", value: env.MUSE_WEB_CHROME },
    { label: "Chromium", value: "C:\\Users\\x\\AppData\\Local\\Chromium\\Application\\chrome.exe" },
  ])
})

test("sign-in choices name each Linux browser once, Edge included", () => {
  const env = { PATH: "/usr/bin" }
  // Built through browserCandidates so the paths use this host's separator; the repo's CI runs
  // the same test on Windows, where path.join makes \usr\bin\google-chrome.
  const candidates = browserCandidates("linux", env)
  const by = (name) => candidates.find((file) => path.basename(file) === name)
  const installed = new Set([
    by("google-chrome"),
    by("google-chrome-stable"),
    by("chromium"),
    by("microsoft-edge"),
    by("brave-browser"),
    "/opt/google/chrome/chrome",
  ])
  const exists = (file) => installed.has(file)
  const choices = browserOptions(env, "linux", exists)
  assert.deepEqual(choices, [
    { label: "Google Chrome", value: by("google-chrome") },
    { label: "Chromium", value: by("chromium") },
    { label: "Microsoft Edge", value: by("microsoft-edge") },
    { label: "Brave", value: by("brave-browser") },
  ])
})

test("a browser left in the legacy profile cannot block a new engine", { skip: !executable, timeout: 30_000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "mw-recovery-"))
  const opts = { executable, profileDir: path.join(root, "browser"), headless: true, proxy: "direct" }
  let old, next
  const muse = new Muse({ ...opts, site: "http://127.0.0.1" })
  try {
    assert.equal(browserStatus(), null, "nothing has been started yet")
    old = await launchBrowser(opts)
    const status = browserStatus()
    assert.equal(status.running, true)
    assert.equal(status.path, executable)
    assert.equal(status.isolated, false, "no appCacheDir was given, so nothing was copied")
    next = await muse.start()
    assert.notEqual(next.profileDir, old.profileDir)
    assert.notEqual(next.proc.pid, old.proc.pid)
    assert.equal(browserStatus().running, true, "the newest launch is the one reported")
    assert.ok(await next.browser.send("Browser.getVersion"))
    // Recovery must neither kill another browser nor delete its singleton lock.
    assert.ok(await old.browser.send("Browser.getVersion"))
    await muse.stop()
    assert.equal(existsSync(next.profileDir), false)
    assert.equal(browserStatus().running, false)
  } finally {
    await muse.stop()
    await old?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test("leftover temporary profiles are removed unless a live browser holds them", { skip: process.platform === "win32" && "symlinks need extra rights on Windows" }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "mw-sweep-"))
  const profile = (name, pid) => {
    const dir = path.join(root, name)
    mkdirSync(path.join(dir, "Default"), { recursive: true })
    if (pid) symlinkSync(`${os.hostname()}-${pid}`, path.join(dir, "SingletonLock"))
    return dir
  }
  try {
    const gone = profile("run-gone", 2_147_000_000)
    const unlocked = profile("run-unlocked")
    const live = profile("run-live", process.pid)
    const other = profile("legacy-keep")
    await sweepProfiles(root)
    assert.equal(existsSync(gone), false)
    assert.equal(existsSync(unlocked), false)
    assert.equal(existsSync(live), true)
    assert.equal(existsSync(other), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("a browser that exits during start reports its exit code and stderr", { skip: process.platform === "win32" && "a shell script needs a POSIX host", timeout: 30_000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "mw-start-"))
  const fake = path.join(root, "fake-browser")
  writeFileSync(fake, "#!/bin/sh\necho 'fake-browser: no usable display' >&2\nexit 7\n", { mode: 0o755 })
  try {
    await assert.rejects(
      launchBrowser({ executable: fake, profileDir: path.join(root, "browser"), temporary: true, waitMs: 5000 }),
      (err) => {
        assert.match(err.message, /exited during start \(code 7\)/)
        assert.match(err.message, /no usable display/)
        return true
      },
    )
    assert.deepEqual(readdirSync(path.join(root, "browser")), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("a failed spawn rejects and removes its temporary profile", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "mw-spawn-"))
  try {
    await assert.rejects(launchBrowser({ executable: path.join(root, "missing-browser"), profileDir: root, temporary: true }), { code: "ENOENT" })
    assert.deepEqual(readdirSync(root), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
