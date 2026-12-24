// Minimal Chrome DevTools Protocol client over the runtime's own WebSocket (Bun, Node ≥ 22).
// Ported from muse2api's cdp.py (MIT, MUSE2API Authors).
import http from "node:http"
import { shouldBypassProxy } from "./net.mjs"

export class CDPError extends Error {}

export class CDP {
  static connect(url, { timeoutMs = 90_000 } = {}) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url)
      const timer = setTimeout(() => {
        ws.close()
        reject(new CDPError(`CDP connect timed out: ${url}`))
      }, 15_000)
      ws.addEventListener("open", () => {
        clearTimeout(timer)
        resolve(new CDP(ws, timeoutMs))
      })
      ws.addEventListener("error", () => {
        clearTimeout(timer)
        reject(new CDPError(`CDP connect failed: ${url}`))
      })
    })
  }

  constructor(ws, timeoutMs) {
    this.ws = ws
    this.timeoutMs = timeoutMs
    this.nextId = 0
    this.pending = new Map()
    this.closed = false
    this.closers = []
    ws.addEventListener("message", (ev) => {
      let msg
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8"))
      } catch {
        return
      }
      const waiter = msg.id != null ? this.pending.get(msg.id) : null
      if (!waiter) return
      this.pending.delete(msg.id)
      clearTimeout(waiter.timer)
      if (msg.error) waiter.reject(new CDPError(`${waiter.method}: ${msg.error.message ?? JSON.stringify(msg.error)}`))
      else waiter.resolve(msg.result ?? {})
    })
    ws.addEventListener("close", () => this._drain())
  }

  _drain() {
    this.closed = true
    for (const fn of this.closers.splice(0)) {
      try { fn() } catch {}
    }
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(new CDPError(`${waiter.method}: connection closed`))
    }
    this.pending.clear()
  }

  send(method, params = {}, timeoutMs = this.timeoutMs) {
    if (this.closed) return Promise.reject(new CDPError(`${method}: connection closed`))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new CDPError(`CDP ${method} timed out`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, method })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err)
      }
    })
  }

  async js(expression, { awaitPromise = false, timeoutMs } = {}) {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise }, timeoutMs)
    return r.result && "value" in r.result ? r.result.value : undefined
  }

  // Called once when the socket goes away, whoever closed it.
  onClose(fn) {
    if (this.closed) fn()
    else this.closers.push(fn)
  }

  close() {
    this._drain()
    try {
      this.ws.close()
    } catch {}
  }
}

export async function httpJSON(url, timeoutMs = 5000) {
  const parsed = new URL(url)
  // Avoid env HTTP(S)_PROXY for loopback DevTools endpoints in both Node and Bun.
  if (parsed.protocol === "http:" && shouldBypassProxy(parsed, {})) {
    return new Promise((resolve, reject) => {
      const req = http.get(parsed, { agent: false, headers: { connection: "close" } }, (res) => {
        let body = ""
        res.setEncoding("utf8")
        res.on("data", (chunk) => { body += chunk })
        res.on("error", reject)
        res.on("end", () => {
          const status = res.statusCode ?? 0
          if (status < 200 || status >= 300) return reject(new Error(`HTTP ${status}`))
          try {
            resolve(JSON.parse(body))
          } catch (err) {
            reject(err)
          }
        })
      })
      req.setTimeout(timeoutMs, () => req.destroy(new Error(`HTTP timeout: ${url}`)))
      req.on("error", reject)
    })
  }
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}
