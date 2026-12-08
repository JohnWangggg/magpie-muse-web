import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { appBundle, isolateApp, PRIVATE_BUNDLE_ID, sweepApps } from "../engine/macos-app.mjs"

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

test("a clone is made once per browser build and then reused", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "muse-app-test-"))
  const cacheDir = path.join(root, "apps")
  const app = path.join(root, "Test.app")
  mkdirSync(path.join(app, "Contents", "MacOS"), { recursive: true })
  writeFileSync(path.join(app, "Contents", "Info.plist"), "plist")
  writeFileSync(path.join(app, "Contents", "MacOS", "Test"), "bin")
  const executable = path.join(app, "Contents", "MacOS", "Test")

  const calls = []
  // cp -cR is what makes the staging tree; the fake stands in for it.
  const run = (file, args) => {
    calls.push([file, args])
    if (file === "/bin/cp") {
      const staging = args[2]
      mkdirSync(path.join(staging, "Contents", "MacOS"), { recursive: true })
      writeFileSync(path.join(staging, "Contents", "MacOS", "Test"), "bin")
    }
  }

  const first = isolateApp(executable, cacheDir, { platform: "darwin", run })
  assert.ok(first.startsWith(cacheDir + path.sep), first)
  assert.ok(first.endsWith(path.join("Contents", "MacOS", "Test")))
  assert.ok(existsSync(first))
  assert.deepEqual(calls.map(([file]) => path.basename(file)), ["cp", "plutil", "codesign"])
  // The bundle is resolved first (MUSE_WEB_CHROME may be a symlink), so compare real paths.
  assert.deepEqual(calls[0][1].slice(0, 2), ["-cR", realpathSync(app)])
  assert.ok(calls[1][1].includes(PRIVATE_BUNDLE_ID))
  assert.ok(calls[1][1].at(-1).endsWith(path.join("Contents", "Info.plist")))
  assert.deepEqual(calls[2][1].slice(0, 4), ["--force", "--sign", "-", "--identifier"])
  assert.equal(calls[2][1].at(-1).endsWith(".new"), true)

  calls.length = 0
  // Same build: the second launch starts the clone and touches nothing.
  assert.equal(isolateApp(executable, cacheDir, { platform: "darwin", run }), first)
  assert.deepEqual(calls, [])

  rmSync(root, { recursive: true, force: true })
})

test("a browser that cannot be cloned is started as given", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "muse-app-test-"))
  const cacheDir = path.join(root, "apps")
  const app = path.join(root, "Test.app")
  mkdirSync(path.join(app, "Contents", "MacOS"), { recursive: true })
  writeFileSync(path.join(app, "Contents", "Info.plist"), "plist")
  const executable = path.join(app, "Contents", "MacOS", "Test")
  writeFileSync(executable, "bin")

  const failing = isolateApp(executable, cacheDir, {
    platform: "darwin",
    run: () => {
      throw new Error("Operation not permitted")
    },
  })
  assert.equal(failing, null)
  // No half-made clone is left behind for the next launch to trust.
  assert.deepEqual(existsSync(cacheDir) ? readdirSync(cacheDir) : [], [])

  // A host whose signing tools refuse is also a plain fallback, not an error.
  const unsigned = isolateApp(executable, cacheDir, {
    platform: "darwin",
    run: (file, args) => {
      if (file === "/usr/bin/codesign") throw new Error("code object is not signed at all")
      mkdirSync(path.join(args[2], "Contents", "MacOS"), { recursive: true })
    },
  })
  assert.equal(unsigned, null)

  rmSync(root, { recursive: true, force: true })
})

test("isolation is macOS only, and only for an app bundle", () => {
  assert.equal(isolateApp("/usr/bin/google-chrome", "/tmp/apps", { platform: "linux" }), null)
  assert.equal(isolateApp("/usr/bin/google-chrome", "/tmp/apps", { platform: "darwin" }), null)
  assert.equal(isolateApp("C:\\Chrome\\chrome.exe", "/tmp/apps", { platform: "darwin" }), null)
  assert.equal(isolateApp(CHROME, "", { platform: "darwin" }), null)
})

test("an app bundle is found above Contents/MacOS on any platform", () => {
  assert.equal(appBundle(CHROME), "/Applications/Google Chrome.app")
  assert.equal(appBundle("/Users/x/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"), "/Users/x/Applications/Brave Browser.app")
  assert.equal(appBundle("/usr/bin/chromium"), null)
  assert.equal(appBundle(""), null)
})

test("clones untouched for a month are swept, the one in use is kept", () => {
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), "muse-apps-"))
  const now = Date.now()
  const make = (name, ageDays) => {
    const dir = path.join(cacheDir, name)
    mkdirSync(dir, { recursive: true })
    const at = new Date(now - ageDays * 86_400_000)
    utimesSync(dir, at, at)
    return dir
  }
  const old = make("Chrome-old.app", 40)
  const recent = make("Chrome-recent.app", 2)
  const current = make("Chrome-current.app", 40)

  sweepApps(cacheDir, "Chrome-current.app", now)
  assert.equal(existsSync(old), false)
  // A clone from another browser build still in use elsewhere keeps its blocks.
  assert.equal(existsSync(recent), true)
  assert.equal(existsSync(current), true)
  assert.equal(statSync(current).isDirectory(), true)

  rmSync(cacheDir, { recursive: true, force: true })
})
