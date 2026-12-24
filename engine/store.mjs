// Accounts kept by the engine: handle → {cookies, cookies_exp}. Cookies never leave this file
// except into that account's own browser context and muse.ai requests.
import { copyFileSync, existsSync, readFileSync, renameSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { expiryMs } from "./muse.mjs"
import { writePrivate } from "./paths.mjs"

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export class Store {
  constructor(file) {
    this.file = file
    this.accounts = {}
    this.readOnly = false
    if (existsSync(file)) {
      try {
        const raw = JSON.parse(readFileSync(file, "utf8"))
        if (raw && typeof raw === "object" && !Array.isArray(raw)) this.accounts = raw
        else throw new Error("accounts file is not an object")
      } catch {
        const backup = `${file}.corrupt-${Date.now()}`
        let backedUp = false
        try {
          renameSync(file, backup)
          backedUp = true
        } catch {
          try {
            copyFileSync(file, backup)
            backedUp = true
          } catch {}
        }
        if (!backedUp) this.readOnly = true
      }
    }
  }

  get(handle) {
    const item = this.accounts[handle]
    return item?.cookies
      ? { id: handle, label: item.label || "", cookies: item.cookies, cookies_exp: item.cookies_exp || {}, generation: item.generation || 1 }
      : null
  }

  handles() {
    return Object.keys(this.accounts)
  }

  count() {
    return Object.keys(this.accounts).length
  }

  save() {
    if (this.readOnly) return
    writePrivate(this.file, JSON.stringify(this.accounts, null, 2) + "\n")
  }

  // label: what Magpie shows for the account; the sign-in time when muse.ai names no one.
  // vm: muse.ai's id for the account's VM, one per account. Signing in again to an account
  // already here renews that one, under its handle and name, rather than adding another.
  add(cookies, exp, label = "", vm = "") {
    const cleanLabel = String(label || "").trim()
    let known = vm && Object.keys(this.accounts).find((h) => this.accounts[h].vm === vm)
    if (!known && EMAIL_RE.test(cleanLabel)) {
      const target = cleanLabel.toLowerCase()
      known = Object.keys(this.accounts).find((h) => String(this.accounts[h].label || "").trim().toLowerCase() === target)
    }
    if (known) {
      const generation = (this.accounts[known].generation || 1) + 1
      this.accounts[known] = {
        ...this.accounts[known],
        cookies,
        cookies_exp: exp || {},
        generation,
        ...(vm ? { vm } : {}),
      }
      this.save()
      return { handle: known, expires: expiryMs(exp), label: this.accounts[known].label, again: true, generation }
    }
    const handle = `muse-${randomBytes(6).toString("hex")}`
    const created = Date.now()
    const name = cleanLabel || `muse.ai ${new Date(created).toLocaleString("sv-SE").slice(0, 16)} 登录`
    const generation = 1
    this.accounts[handle] = { cookies, cookies_exp: exp || {}, label: name, created, generation, ...(vm ? { vm } : {}) }
    this.save()
    return { handle, expires: expiryMs(exp), label: name, generation }
  }

  update(handle, cookies, exp, vm = "", expectedGen = undefined) {
    const current = this.accounts[handle]
    if (!current) return false
    if (expectedGen !== undefined && (current.generation || 1) !== expectedGen) return false
    this.accounts[handle] = { ...current, cookies, cookies_exp: exp || {}, ...(vm ? { vm } : {}) }
    this.save()
    return true
  }

  remove(handle) {
    if (!this.accounts[handle]) return
    delete this.accounts[handle]
    this.save()
  }
}
