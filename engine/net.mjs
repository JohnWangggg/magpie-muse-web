// One proxy decision for both the browser and the engine's own requests:
// MUSE_WEB_PROXY ("direct" or a URL) → the proxy Magpie passes in → the OS proxy → direct.
import { execFileSync } from "node:child_process"

const ENV_NAMES = ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"]
const LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "::1", "[::1]"]

// Chrome reads --proxy-server as host:port after the scheme and rejects a trailing slash
// (ERR_NO_SUPPORTED_PROXIES). A proxy URL has no path, so drop trailing slashes here, once.
function asUrl(value) {
  const v = String(value || "").trim()
  if (!v) return ""
  const url = /^[a-z][\w+.-]*:\/\//i.test(v) ? v : `http://${v}`
  return url.replace(/\/+$/, "")
}

function formatProxyHost(host) {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
}

function splitNoProxy(env = {}) {
  const out = []
  for (const raw of [env.NO_PROXY, env.no_proxy]) {
    if (!raw) continue
    for (const part of String(raw).split(",")) {
      const entry = part.trim()
      if (entry) out.push(entry)
    }
  }
  return out
}

export function buildEngineEnv(baseEnv = process.env, { visible = false, parentPid = process.pid } = {}) {
  const env = withLoopbackNoProxy(baseEnv)
  if (String(baseEnv.MUSE_WEB_PROXY || "").trim().toLowerCase() !== "direct") env.NODE_USE_ENV_PROXY = "1"
  else delete env.NODE_USE_ENV_PROXY
  if (!String(baseEnv.MUSE_WEB_BROWSER || "").trim() && visible) env.MUSE_WEB_BROWSER = "show"
  env.MUSE_WEB_PARENT_PID = String(parentPid)
  return env
}

export function withLoopbackNoProxy(env = process.env) {
  const seen = new Set()
  const entries = []
  for (const entry of [...splitNoProxy(env), ...LOOPBACK_NO_PROXY]) {
    const key = entry.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    entries.push(entry)
  }
  const value = entries.join(",")
  return { ...env, NO_PROXY: value, no_proxy: value }
}

function parseNoProxyEntry(entry) {
  if (entry.startsWith("[")) {
    const m = entry.match(/^\[([^\]]+)\](?::(\d+))?$/)
    if (!m) return null
    return { host: m[1].toLowerCase(), port: m[2] || "" }
  }
  const firstColon = entry.indexOf(":")
  if (firstColon >= 0 && entry.indexOf(":", firstColon + 1) >= 0) {
    return { host: entry.toLowerCase(), port: "" }
  }
  if (firstColon >= 0) {
    return { host: entry.slice(0, firstColon).toLowerCase(), port: entry.slice(firstColon + 1) }
  }
  return { host: entry.toLowerCase(), port: "" }
}

export function shouldBypassProxy(url, env = process.env) {
  let parsed
  try {
    const raw = typeof url === "string" || url instanceof URL ? url : url?.url
    parsed = url instanceof URL ? url : new URL(String(raw))
  } catch {
    return false
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (host === "127.0.0.1" || host === "localhost" || host === "::1") return true
  const urlPort = parsed.port || (parsed.protocol === "https:" || parsed.protocol === "wss:" ? "443" : parsed.protocol === "http:" || parsed.protocol === "ws:" ? "80" : "")
  for (const entry of splitNoProxy(env)) {
    if (entry === "*") return true
    const rule = parseNoProxyEntry(entry)
    if (!rule) continue
    if (rule.port && rule.port !== urlPort) continue
    const clean = rule.host.replace(/^\*\./, "").replace(/^\.+/, "").replace(/^\[|\]$/g, "")
    if (!clean) continue
    if (host === clean || host.endsWith(`.${clean}`)) return true
  }
  return false
}

export function parseScutil(out) {
  const get = (k) => (String(out).match(new RegExp(`\\b${k}\\s*:\\s*(\\S+)`)) || [])[1]
  for (const kind of ["HTTPS", "HTTP"]) {
    if (get(`${kind}Enable`) === "1" && get(`${kind}Proxy`)) return `http://${formatProxyHost(get(`${kind}Proxy`))}:${get(`${kind}Port`) || 80}`
  }
  if (get("SOCKSEnable") === "1" && get("SOCKSProxy")) return `socks5://${formatProxyHost(get("SOCKSProxy"))}:${get("SOCKSPort") || 1080}`
  return ""
}

// Windows "ProxyServer" is either host:port or "http=h:p;https=h:p;socks=h:p".
export function parseWinProxy(enable, server) {
  if (!/0x1\b/.test(String(enable)) || !server) return ""
  const s = String(server).trim()
  if (!s.includes("=")) return asUrl(s)
  const parts = Object.fromEntries(s.split(";").map((p) => p.split("=").map((x) => x.trim())))
  if (parts.https) return asUrl(parts.https)
  if (parts.http) return asUrl(parts.http)
  if (parts.socks) return asUrl(`socks5://${parts.socks}`)
  return ""
}

export function systemProxy(platform = process.platform, run = execFileSync) {
  try {
    if (platform === "darwin") return parseScutil(run("scutil", ["--proxy"], { encoding: "utf8", timeout: 3000 }))
    if (platform === "win32") {
      const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"
      const q = (v) => {
        const out = run("reg", ["query", key, "/v", v], { encoding: "utf8", timeout: 3000, windowsHide: true })
        return (String(out).match(new RegExp(`${v}\\s+REG_\\w+\\s+(.+)`)) || [])[1]?.trim() || ""
      }
      return parseWinProxy(q("ProxyEnable"), q("ProxyServer"))
    }
  } catch {}
  return ""
}

// Returns "direct" or a proxy URL.
export function resolveProxy(env = process.env, platform = process.platform, run = execFileSync) {
  const own = String(env.MUSE_WEB_PROXY || "").trim()
  if (own) return own.toLowerCase() === "direct" ? "direct" : asUrl(own)
  for (const name of ENV_NAMES) {
    const v = asUrl(env[name])
    if (v) return v
  }
  return systemProxy(platform, run) || "direct"
}

// fetch that goes through the same proxy. Bun takes it per request; Node reads it from the
// environment when started with NODE_USE_ENV_PROXY=1 (the plugin starts the engine that way).
export function proxiedFetch(proxy, env = process.env, base = globalThis.fetch, { isBun = typeof globalThis.Bun !== "undefined" } = {}) {
  if (typeof env === "function") {
    base = env
    env = process.env
  }
  if (!proxy || proxy === "direct" || !isBun) return base
  return (url, init = {}) => (shouldBypassProxy(url, env) ? base(url, init) : base(url, { ...init, proxy }))
}
