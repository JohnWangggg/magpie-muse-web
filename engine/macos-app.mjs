// macOS only: give the engine's browser its own bundle identity.
//
// LaunchServices decides "this app is already running" by bundle id. The engine's Chrome carries
// the same com.google.Chrome as the one in the Dock, so once the engine starts its headless
// (window-less) Chrome, clicking the real icon only asks that running app for a window: nothing
// appears and the daily browser cannot start. A clone of the .app carrying a private bundle id
// is a different app to macOS, so the icon opens Chrome again while the engine keeps its own.
// The clone is an APFS clonefile (no extra disk), reused until the original changes.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync } from "node:fs"
import path from "node:path"

export const PRIVATE_BUNDLE_ID = "com.magpie.muse-web.browser"

const DAY = 86_400_000
const STALE_MS = 30 * DAY

// "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" → "/Applications/Google Chrome.app"
export function appBundle(executable) {
  const file = String(executable || "")
  const marker = `${path.sep}Contents${path.sep}MacOS${path.sep}`
  const at = file.lastIndexOf(marker)
  if (at < 0) return null
  const bundle = file.slice(0, at)
  return bundle.endsWith(".app") ? bundle : null
}

// Like appBundle, but follows a symlinked executable: MUSE_WEB_CHROME may name one, and the
// launcher's refusal to fall back must see the bundle behind it too.
export function realAppBundle(executable) {
  const file = String(executable || "")
  try {
    return appBundle(realpathSync(file)) || appBundle(file)
  } catch {
    return appBundle(file)
  }
}

function stamp(file) {
  try {
    const { mtimeMs, size } = statSync(file)
    return `${mtimeMs}:${size}`
  } catch {
    return "0"
  }
}

// Identifies this build of this browser, so an update makes a fresh clone and not a stale one.
function tagOf(app, bin) {
  const parts = [app, bin, stamp(path.join(app, "Contents", "Info.plist")), stamp(path.join(app, "Contents", "MacOS", bin))]
  return createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 10)
}

// Returns the executable of a private clone under cacheDir, or null when this host has no way to
// make one — the caller then starts the browser as given, exactly as before.
export function isolateApp(
  executable,
  cacheDir,
  {
    platform = process.platform,
    exists = existsSync,
    run = (file, args) => execFileSync(file, args, { stdio: "ignore" }),
    now = Date.now(),
  } = {},
) {
  if (platform !== "darwin" || !cacheDir) return null
  let file = String(executable || "")
  // Already ours: a previous call's clone, or the browser this engine was told to use.
  if (file.startsWith(cacheDir + path.sep) && exists(file)) return file
  // MUSE_WEB_CHROME may name a symlink; the bundle is found from the file it points at.
  try {
    file = realpathSync(file)
  } catch {
    return null
  }
  const app = appBundle(file)
  if (!app) return null
  const bin = path.basename(file)
  const copy = path.join(cacheDir, `${path.basename(app, ".app")}-${tagOf(app, bin)}.app`)
  const target = path.join(copy, "Contents", "MacOS", bin)
  if (exists(target)) {
    // Reuse keeps the clone in use and therefore recent, so sweepApps never deletes it.
    try {
      const at = new Date(now)
      utimesSync(copy, at, at)
    } catch {}
    return target
  }
  const staging = `${copy}.${process.pid}.new`
  try {
    mkdirSync(cacheDir, { recursive: true })
    rmSync(staging, { recursive: true, force: true })
    // -c clones on APFS; without it a 1.5 GB Chrome would be copied in full every time.
    run("/bin/cp", ["-cR", app, staging])
    // APFS copies Finder/ACL metadata (and with it com.apple.provenance) onto the
    // clone. codesign refuses those attributes with "resource fork, Finder
    // information, or similar detritus not allowed", which used to make us fall
    // back to the original bundle and take over the daily Chrome's app identity.
    run("/usr/bin/xattr", ["-cr", staging])
    run("/usr/bin/plutil", ["-replace", "CFBundleIdentifier", "-string", PRIVATE_BUNDLE_ID, path.join(staging, "Contents", "Info.plist")])
    // Changing Info.plist breaks the original seal, so the copy is signed again in place.
    run("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", PRIVATE_BUNDLE_ID, staging])
    // A copy here without its executable is a broken leftover, not a usable clone.
    if (!exists(target)) rmSync(copy, { recursive: true, force: true })
    try {
      renameSync(staging, copy)
    } catch (err) {
      // Another launch finished the same clone first: its copy is just as good.
      if (!exists(target)) throw err
    }
  } catch {
    rmSync(staging, { recursive: true, force: true })
    return null
  }
  if (!exists(target)) return null
  sweepApps(cacheDir, path.basename(copy), now)
  return target
}

// After a browser update the previous clone still holds the old build's blocks; the copy in use
// is touched on every launch, so anything untouched for a month is stale.
export function sweepApps(cacheDir, keep, now = Date.now()) {
  let names = []
  try {
    names = readdirSync(cacheDir)
  } catch {
    return
  }
  for (const name of names) {
    if (name === keep) continue
    const dir = path.join(cacheDir, name)
    try {
      // Staging trees of an interrupted launch; a clone in progress is minutes old at most.
      const stale = name.endsWith(".new") ? now - statSync(dir).mtimeMs > DAY : now - statSync(dir).mtimeMs > STALE_MS
      if (!stale) continue
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
}
