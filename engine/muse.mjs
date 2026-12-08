// Drives muse.ai's web chat for one named account at a time per page.
// The page logic is ported from muse2api's MuseEngine chat path (MIT, MUSE2API Authors):
// renew_session_http, _apply_cookies, _wait_ws_ready, reset_thread, ensure_page, _send,
// _poll_chat and chat_stream. Selectors and timings are kept as muse2api has them, except the
// first-token wait, raised from 40 s to 90 s after cold starts were measured at 30–47 s.
import { randomUUID } from "node:crypto"
import { CDP } from "./cdp.mjs"
import { launchBrowser } from "./browser.mjs"

// Cookies a sign-in must have before it counts. muse.ai used to add hatch_gw and hatch_vml
// when the chat page opened; it no longer sends either (#2, #3). Saved when a response
// sets them, never waited for.
export const ESSENTIAL = ["hatch_sess", "hatch_native_auth_device"]

export class AuthError extends Error {}
export class GenerationError extends Error {}
// muse.ai says the account has used up its allowance: another account should answer.
export class QuotaError extends GenerationError {}
// The page refused the message as too long before it answered; retry with a smaller history.
export class PromptTooLongError extends GenerationError {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36"

export function cookieHeader(cookies) {
  return Object.entries(cookies || {}).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join("; ")
}

// Logs and error bodies end up in bug reports. Strip the shapes that carry credentials.
export function redact(text) {
  return String(text ?? "")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***")
    .replace(/([?&](?:key|token|access_token|refresh_token|api_key)=)[^&\s]+/gi, "$1***")
    .replace(/\b(hatch_[a-z_]+)=([^;\s]+)/gi, "$1=***")
}

// Set-Cookie lines → {cookies, exp} with exp in unix seconds.
export function parseSetCookies(lines, now = Date.now()) {
  const cookies = {}
  const exp = {}
  for (const line of lines || []) {
    const [pair, ...attrs] = String(line).split(";")
    const at = pair.indexOf("=")
    if (at <= 0) continue
    const name = pair.slice(0, at).trim()
    const value = pair.slice(at + 1).trim()
    if (value) cookies[name] = value
    for (const attr of attrs) {
      const [k, ...rest] = attr.split("=")
      const key = k.trim().toLowerCase()
      const v = rest.join("=").trim()
      if (key === "max-age" && /^-?\d+$/.test(v)) exp[name] = Math.floor(now / 1000) + Number(v)
      else if (key === "expires" && !(name in exp)) {
        const t = Date.parse(v)
        if (Number.isFinite(t)) exp[name] = Math.floor(t / 1000)
      }
    }
  }
  return { cookies, exp }
}

// The session cookie that decides expiry, in milliseconds; null when unknown.
export function expiryMs(exp) {
  const pos = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0)
  if (pos(exp?.hatch_vml)) return pos(exp.hatch_vml) * 1000
  const vals = ESSENTIAL.map((n) => pos(exp?.[n])).filter(Boolean)
  return vals.length ? Math.min(...vals) * 1000 : null
}

// A readable name for the account from /api/session, when muse.ai sends one. Never a cookie.
export function labelOf(body) {
  for (const src of [body, body?.user, body?.account, body?.profile]) {
    if (!src || typeof src !== "object") continue
    for (const k of ["email", "user_email", "username", "display_name", "name"]) {
      const v = src[k]
      if (typeof v === "string" && v.trim() && v.length <= 120) return v.trim()
    }
  }
  return ""
}

export async function renewSession(site, cookies, expires, { fetchImpl = fetch, wakeVm = true } = {}) {
  let cur = { ...(cookies || {}) }
  const exp = { ...(expires || {}) }
  const headers = {
    "user-agent": UA,
    origin: site,
    referer: `${site}/thread/new`,
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
    cookie: cookieHeader(cur),
  }
  let res
  try {
    res = await fetchImpl(`${site}/api/session`, { headers, redirect: "manual", signal: AbortSignal.timeout(12_000) })
  } catch (err) {
    throw new GenerationError(`/api/session 网络请求失败 (${err?.name || "Error"})；请检查网络或代理`)
  }
  // Muse may rotate session cookies on a successful response even when no workspace is assigned
  // (muse2api v1.6.11). Parse them before any status decision, so a refusal never leaves the
  // account on a revoked cookie. The error carries them so the caller can persist them.
  const set = parseSetCookies(typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [])
  cur = { ...cur, ...set.cookies }
  Object.assign(exp, set.exp)
  const failed = (err) => {
    err.cookies = cur
    err.cookies_exp = exp
    return err
  }
  if (res.status === 401) throw failed(new AuthError("会话认证失败 (/api/session HTTP 401)，需要重新登录"))
  if (res.status !== 200) {
    throw failed(new GenerationError(res.status === 403
      ? "/api/session HTTP 403：访问被拒绝，请检查出口地区或代理；不能据此判定登录失效"
      : `/api/session HTTP ${res.status}：上游请求未成功`))
  }
  let body
  try {
    body = await res.json()
  } catch {
    throw failed(new GenerationError("/api/session 返回的不是 JSON；会话状态未确认"))
  }
  if (!body || body.status !== "assigned") {
    throw failed(new GenerationError("/api/session 没有返回 assigned 会话；请在官网检查账号状态"))
  }
  if (wakeVm && body.vm_id && body.vm_state !== "DISABLED") {
    try {
      await fetchImpl(`${site}/api/hatch/vm/wake`, {
        method: "POST",
        headers: { ...headers, cookie: cookieHeader(cur), "content-type": "application/json" },
        body: JSON.stringify({ vm_id: body.vm_id, retry_count: 0, connect_attempt_id: randomUUID() }),
        signal: AbortSignal.timeout(8000),
      })
    } catch {}
  }
  return {
    cookies: cur,
    cookies_exp: exp,
    label: labelOf(body),
    vm: typeof body.vm_id === "string" ? body.vm_id : "",
    vmState: typeof body.vm_state === "string" ? body.vm_state : "",
  }
}

// Settings → General → Usage, as the page draws it. Each meter is a progressbar whose
// aria-label names it and whose aria-valuenow is the percent used; the row beside it says when
// it resets or that it never expires, and what is left. Read by structure, not by language.
function usageOnPage() {
  const bars = [...document.querySelectorAll('[role="progressbar"][aria-valuenow]')]
  return bars.map((bar) => {
    const row = bar.parentElement
    const texts = row ? [...row.querySelectorAll('[data-slot="text"]')].map((e) => (e.innerText || "").replace(/\s+/g, " ").trim()).filter(Boolean) : []
    return { name: bar.getAttribute("aria-label") || texts[0] || "", used: Number(bar.getAttribute("aria-valuenow")), texts }
  }).filter((m) => m.name && Number.isFinite(m.used))
}

// The settings button is the bottom one of the left rail, a menu that opens on a key press.
// The server's HTML already has it; it answers only once the page has hydrated.
function settingsButton() {
  const h = document.querySelector("[data-hatch-shell-hydration-state]")
  if (h && h.getAttribute("data-hatch-shell-hydration-state") !== "hydrated") return false
  const r = (e) => e.getBoundingClientRect()
  const rail = [...document.querySelectorAll("button, [role=button]")].filter((e) => e.offsetParent && r(e).left < 80 && r(e).width > 0)
  rail.sort((a, b) => r(b).top - r(a).top)
  if (!rail[0]) return false
  rail[0].focus()
  return true
}

// In that menu, Settings is the item with the "⌘," / "Ctrl+," shortcut, or the one labelled
// Settings / 设置 / 設定 when the shortcut is not part of the text.
export function settingsItem() {
  const items = [...document.querySelectorAll('[role="menuitem"]')]
  const it = items.find((e) => /,\s*$/.test((e.innerText || "").trim())) || items.find((e) => /设置|設定|settings/i.test(e.innerText || ""))
  if (!it) return false
  it.focus()
  return true
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]

// "每周限额将在 10月15日重置" / "Weekly limit resets Oct 15" → that day's local midnight, this
// year or the next; null when the line names no day.
export function resetDate(text, now = Date.now()) {
  const s = String(text || "")
  let m = s.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/)
  let month, day
  if (m) [month, day] = [Number(m[1]) - 1, Number(m[2])]
  else if ((m = s.match(/\b([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})\b/)) && MONTHS.includes(m[1].toLowerCase())) [month, day] = [MONTHS.indexOf(m[1].toLowerCase()), Number(m[2])]
  else if ((m = s.match(/\b(\d{1,2})\s+([A-Za-z]{3})[a-z]*\b/)) && MONTHS.includes(m[2].toLowerCase())) [month, day] = [MONTHS.indexOf(m[2].toLowerCase()), Number(m[1])]
  else return null
  const year = new Date(now).getFullYear()
  let at = new Date(year, month, day).getTime()
  if (at < now - 86_400_000) at = new Date(year + 1, month, day).getTime()
  return at
}

// The page's meters → Magpie's usage windows and plan name.
export function usageCard(meters, now = Date.now()) {
  const windows = []
  let plan = ""
  for (const m of meters || []) {
    const [, note = "", detail = ""] = m.texts || []
    const resets = resetDate(note, now)
    const left = detail.match(/[（(]([^）)]+)[）)]/)?.[1] || ""
    const weekly = /每(?:周|週|星期)|weekly|\bweek\b/i.test(note)
    const daily = /每[日天]|daily|\bday\b/i.test(note) && !weekly
    const extra = !resets && (/额外|額外|extra|additional/i.test(m.name) || /不[过過]期|never/i.test(note))
    if (!plan && resets) plan = m.name
    windows.push({
      name: weekly ? "每周" : daily ? "每日" : extra ? "额外额度" : m.name,
      used: Math.max(0, Math.min(100, m.used)),
      ...(resets ? { resetsAt: new Date(resets).toISOString() } : {}),
      ...(left ? { display: left } : {}),
    })
  }
  return { plan, windows }
}

// The page's own words for a VM it is not connected to, in English and both Chinese scripts.
const CONNECTING = /Connecting\.\.\.|正在连接|正在連線/
const STUCK = /Still sending|仍在发送中|仍在傳送中|Connecting\.\.\.|正在连接|正在連線/
// The VM is still booting; the page says so in English or either Chinese script.
const WARMING = /正在预热|正在預熱|warming up/i
// The page refused the message itself before any answer appeared.
const PROMPT_TOO_LONG = /(?:too long|message is too long|prompt is too long|exceeds? .{0,20}(?:limit|length)|maximum context|上下文.{0,10}(?:过长|過長|太长|太長|上限)|(?:消息|訊息).{0,10}(?:过长|過長|太长|太長)|(?:内容|內容).{0,10}(?:过长|過長))/i

const READY_JS = `(function(){
  if (document.readyState !== 'complete') return 'loading';
  if (!document.querySelector('textarea')) return 'no-ta';
  var h = document.querySelector('[data-hatch-shell-hydration-state]');
  if (h && h.getAttribute('data-hatch-shell-hydration-state') !== 'hydrated') return 'hydrating';
  var b = document.body ? (document.body.innerText || '') : '';
  if (${CONNECTING}.test(b)) return 'connecting';
  return 'ready';
})()`

const STOP_JS = `(function(){
  var b = document.querySelector('[data-testid="hatch-composer-stop-button"]')
    || document.querySelector('button[aria-label*="Stop" i]')
    || document.querySelector('button[aria-label*="停止"]');
  if (b) b.click();
  return !!b;
})()`

const NEEDS_NAV_JS = (forChat) => `(function(forChat){
  var d = document.querySelector('[role="dialog"]');
  if (d) { var b = d.querySelector('button[aria-label*="close" i], button'); if (b) b.click(); }
  var scope = document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]') || document.body;
  var bubbleCount = scope ? scope.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]').length : 0;
  var hasAtts = document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]').length > 0;
  var hasStop = !!(document.querySelector('[data-testid="hatch-composer-stop-button"]')
    || document.querySelector('button[aria-label*="Stop" i]')
    || document.querySelector('button[aria-label*="停止"]'));
  var bodyTxt = document.body ? (document.body.innerText || '') : '';
  var hasStuck = ${STUCK}.test(bodyTxt);
  if (hasStop) return 'stop-button';
  if (hasStuck) return 'stuck';
  if (hasAtts) return 'attachments';
  if (forChat) return bubbleCount >= 24 ? 'long-thread' : '';
  return ((window.location.pathname !== '/thread/new') || bubbleCount > 0) ? 'not-new' : '';
})(${forChat ? "true" : "false"})`

const POLL_JS = `(function(){
  var scroller=document.querySelector('[class*="hatch-chat-scroll"],[class*="chat-scroll"]');
  if(scroller&&scroller.scrollHeight>scroller.clientHeight+40) scroller.scrollTop=scroller.scrollHeight;
  var scope=document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]')||document.body;
  var bs=[].slice.call(scope.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]'))
    .filter(function(b){return /hatch-agent-bubble-bg/.test(b.className||'');});
  // The reply text is .prose, so suggested-reply buttons beside it stay out. A generated picture's
  // caption can sit outside .prose; an empty prose falls back to the bubble text without buttons.
  function said(b){var p=b.querySelectorAll('.prose');
    var fromProse=(p.length?[].map.call(p,function(x){return x.innerText||'';}).join('\\n\\n'):'').trim();
    if(fromProse) return fromProse;
    var copy=b.cloneNode(true);
    copy.querySelectorAll('button,[role=button]').forEach(function(x){x.remove()});
    return (copy.innerText||'').trim();}
  function usable(src){return src && !/avatar|emoji|twemoji|favicon|icon/i.test(src)}
  function mediaOf(b){
    var out=[], seen={};
    [].slice.call(b.querySelectorAll('img,video')).forEach(function(m){
      var src=m.currentSrc||m.src||'';
      if(!usable(src)||seen[src]) return;
      var w=m.naturalWidth||m.videoWidth||0, h=m.naturalHeight||m.videoHeight||0;
      if(w && h && w<64 && h<64) return;
      seen[src]=1;
      out.push({src:src, kind:m.tagName==='VIDEO'?'video':'image', w:w, h:h});
    });
    return out;
  }
  function pendingOf(b){
    return [].slice.call(b.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]')).some(function(el){
      var m=el.querySelector('img,video')||(el.tagName==='IMG'||el.tagName==='VIDEO'?el:null);
      return !(m && usable(m.currentSrc||m.src||''));
    });
  }
  var last=bs.length?bs[bs.length-1]:null;
  var media=last?mediaOf(last):[];
  var pending=!!(last && pendingOf(last));
  var alive=bs.filter(function(b){return said(b).length>0 || mediaOf(b).length>0 || pendingOf(b);});
  var nonEmpty=bs.filter(function(b){return said(b).length>0;});
  var txt=nonEmpty.length?said(nonEmpty[nonEmpty.length-1]):'';
  var stop=!!(document.querySelector('[data-testid="hatch-composer-stop-button"]')
    ||document.querySelector('button[aria-label*="Stop" i]')
    ||document.querySelector('button[aria-label*="停止"]'));
  return JSON.stringify({cnt:alive.length,txt:txt,stop:stop,media:media,pending:pending});
})()`

const SETTER_JS = (text) => `(function(t){var ta=document.querySelector('textarea');
  if(!ta) return 0; ta.focus();
  var s=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;
  s.call(ta,t);
  ta.dispatchEvent(new Event('input',{bubbles:true}));
  ta.dispatchEvent(new Event('change',{bubbles:true}));
  return (ta.value||'').length;})(${JSON.stringify(text)})`

const SEND_BUTTON_JS = `(function(){
  var ta=document.querySelector('textarea');
  if(!ta) return 'no-ta';
  var sendLabel=/^(?:发送|發送|傳送|send)(?:\\s*(?:消息|訊息|message))?$/i;
  function isSend(x){
    var a=(x.getAttribute('aria-label')||'').trim();
    var id=(x.getAttribute('data-testid')||'').trim();
    var t=(x.innerText||'').trim();
    if(/stop|停止|取消|cancel/i.test(a+' '+id+' '+t)) return false;
    if(sendLabel.test(a)) return true;
    if(/(?:^|[-_])send(?:$|[-_])/i.test(id)) return true;
    return t.length<=16 && sendLabel.test(t);
  }
  function pick(root){
    return [].slice.call(root.querySelectorAll('button,[role=button]'))
      .filter(function(x){return x.offsetParent!==null;})
      .find(isSend);
  }
  var b=null;
  var scope=ta.closest('form') || ta.closest('[data-testid*="composer"]') || ta.closest('[class*="composer"]');
  if(scope) b=pick(scope);
  for(var el=ta.parentElement, d=0; !b && el && el!==document.body && d<6; el=el.parentElement, d++){
    b=pick(el);
  }
  if(!b){
    // Some Muse builds render the send control in a sibling portal, not the composer's subtree.
    // Fall back to the page, but never to the sidebar's navigation buttons.
    b=[].slice.call(document.querySelectorAll('button,[role=button]'))
      .filter(function(x){return x.offsetParent!==null && !x.closest('nav,aside,[role=navigation]');})
      .find(isSend);
  }
  if(!b)return 'no-button'; if(b.disabled)return 'disabled'; b.click(); return 'clicked';})()`

const SIGNED_OUT = /log in|sign in|create an account|登录|登入|use another account/

// The page's own text outside the conversation's bubbles: what muse.ai says, not the model.
const NOTICE_JS = `(function(){
  var t = document.body ? (document.body.innerText || '') : '';
  document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]').forEach(function(b){
    var s = (b.innerText || '').trim(); if (s) t = t.split(s).join(' ');
  });
  return t.slice(-1500);
})()`
// muse.ai's own wording ("已用完使用额度" / "已用完使用額度") and muse2api's list.
const QUOTA_SPENT = /已用完使用[额額]度|[额額]度不足|[积積]分不足|[达達]到上限|out of credits|usage limit|reached your (?:weekly )?limit|token limit/i
const ZERO_WIDTH = /[\u200b-\u200d\u2060\ufeff]/g
// a line that is so far only a list marker, heading mark or fence: the page may restyle it away
const UNSETTLED_TAIL = /(^|\n)[ \t]*(?:[-*+>#]+|\d+[.)]|`{1,3})?[ \t]*$/

// Chat Completions has no image part here: a picture the page generated goes out as markdown,
// which is what Magpie and other clients already render. blob: URLs are converted before this.
export function mediaMarkdown(items) {
  return (items || []).flatMap((m) => {
    const url = String(m?.url || m?.src || "")
    if (!url) return []
    return [m.kind === "video" ? `[视频](${url})` : `![](${url})`]
  }).join("\n")
}

// The next piece of a reply to stream, given what has been sent and the bubble's text now. The
// page restyles text while it streams (a "-" becomes a list item), so a bubble that no longer
// starts with what was sent gives only what lies past their common start, and one that shrank
// gives nothing until it grows past it. final: the reply is done; nothing is held back.
export function settle(sent, txt, final = false) {
  let t = txt.replace(ZERO_WIDTH, "")
  if (!final) {
    const m = t.match(UNSETTLED_TAIL)
    if (m) t = t.slice(0, m.index + m[1].length)
  }
  if (t.startsWith(sent)) return { delta: t.slice(sent.length), sent: t }
  if (t.length <= sent.length) return { delta: "", sent }
  let i = 0
  while (sent[i] === t[i]) i++
  return { delta: t.slice(i), sent: t }
}

const USAGE_RETRY_MS = 2 * 60_000
const VERIFY = "\u0000verify"
const VERIFY_PROMPT = "这是一条连通测试，请只回复：OK"

export class Muse {
  constructor({
    site = "https://muse.ai",
    executable,
    appCacheDir,
    profileDir,
    headless = true,
    hidden = false,
    proxy = "",
    fetchImpl = fetch,
    firstTokenMs = 90_000,
    chatTimeoutMs = 300_000,
    // A tool request can pause between its progress line and its tool call. Plain replies cannot,
    // so the long quiet applies only when the request carries tools.
    quietMs = 4_000,
    shortQuietMs = 500,
    stopQuietMs = 15_000,
    loadMs = 30_000,
    onCookies = () => {},
    onLost = () => {},
  }) {
    this.onLost = onLost
    this.site = site.replace(/\/+$/, "")
    this.host = new URL(this.site).hostname
    this.opts = { executable, appCacheDir, profileDir, headless, hidden, proxy }
    this.fetchImpl = fetchImpl
    this.firstTokenMs = firstTokenMs
    this.chatTimeoutMs = chatTimeoutMs
    this.quietMs = quietMs
    this.shortQuietMs = shortQuietMs
    this.stopQuietMs = stopQuietMs
    this.loadMs = loadMs
    this.onCookies = onCookies
    this.accounts = new Map()
    // account id → {at, plan, windows}; survives the browser closing, read again when it runs
    this.usage = new Map()
    this.reading = new Map()
    // account id → when its last reading failed; a VM still connecting isn't asked every poll
    this.usageFailed = new Map()
    this.started = null
  }

  usageOf(accountId) {
    return this.usage.get(accountId) || null
  }

  // Reads the account's usage in a throwaway tab of its context, once at a time. Never starts
  // the browser or a context for it: an idle account keeps the last reading.
  readUsage(account, { maxAgeMs = 0 } = {}) {
    const a = this.accounts.get(account.id)
    const had = this.usage.get(account.id)
    if (had && Date.now() - had.at < maxAgeMs) return Promise.resolve(had)
    if (!this.started || !a?.contextId) return Promise.resolve(had || null)
    if (this.reading.has(account.id)) return this.reading.get(account.id)
    if (Date.now() - (this.usageFailed.get(account.id) || 0) < USAGE_RETRY_MS) return Promise.resolve(had || null)
    const run = this.openUsage(a).then((meters) => {
      if (!meters.length) throw new GenerationError("设置页的使用情况没有加载出来（账号的虚拟机可能还在预热）")
      const got = { at: Date.now(), ...usageCard(meters) }
      this.usage.set(account.id, got)
      this.usageFailed.delete(account.id)
      return got
    }).catch((err) => {
      this.usageFailed.set(account.id, Date.now())
      throw err
    }).finally(() => this.reading.delete(account.id))
    this.reading.set(account.id, run)
    return run
  }

  async openUsage(a) {
    const { browser, port } = await this.start()
    const { targetId } = await browser.send("Target.createTarget", { url: "about:blank", browserContextId: a.contextId, background: true })
    // a cold browser can take longer than 15 s to answer a navigation while it loads other tabs
    const page = await CDP.connect(`ws://127.0.0.1:${port}/devtools/page/${targetId}`, { timeoutMs: this.loadMs + 15_000 })
    const press = async () => {
      for (const type of ["keyDown", "keyUp"]) {
        await page.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(type === "keyDown" ? { text: "\r" } : {}) })
      }
    }
    const until = async (fn, ms) => {
      const end = Date.now() + ms
      while (Date.now() < end) {
        if (await page.js(`(${fn})()`).catch(() => false)) return true
        await sleep(250)
      }
      return false
    }
    try {
      await page.send("Page.enable")
      await page.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {})
      await page.send("Page.navigate", { url: `${this.site}/thread/new` })
      if (!(await until(settingsButton, this.loadMs))) throw new GenerationError("没有找到设置按钮")
      let open = false
      for (let i = 0; i < 3 && !open; i++) {
        await sleep(i ? 1000 : 600)
        await page.js(`(${settingsButton})()`).catch(() => false)
        await press()
        open = await until(settingsItem, 2500)
      }
      if (!open) throw new GenerationError("设置菜单没有打开")
      await press()
      // the meters come over the VM's connection: placeholders until it is up
      const shown = await until(() => document.querySelectorAll('[role="progressbar"][aria-valuenow]').length > 0, 20_000)
      return shown ? (await page.js(`(${usageOnPage})()`)) || [] : []
    } finally {
      page.close()
      await browser.send("Target.closeTarget", { targetId }).catch(() => {})
    }
  }

  // A browser whose connection dropped (sleep, a crash, someone quitting Chrome) is let go
  // with its contexts and tabs, so the next request starts a new one instead of failing.
  start() {
    if (this.started) return this.started
    const started = launchBrowser({ ...this.opts, temporary: true }).then((b) => {
      const lost = (why) => {
        if (this.started !== started) return
        this.drop()
        this.onLost(why)
        b.close().catch(() => {})
      }
      b.browser.onClose(() => lost("connection closed"))
      b.proc.once("exit", () => lost("browser exited"))
      return b
    }, (err) => {
      if (this.started === started) this.started = null
      throw new GenerationError(`浏览器启动失败: ${err.message}`)
    })
    this.started = started
    return started
  }

  drop() {
    for (const a of this.accounts.values()) a.home?.page.close()
    this.accounts.clear()
    this.started = null
  }

  async stop() {
    const running = await this.started?.catch(() => null)
    this.drop()
    await running?.close()
  }

  // Whether the account's page is open and connected in a running browser, and how many
  // conversations it holds threads for.
  state(accountId) {
    const a = this.accounts.get(accountId)
    const open = !!(a?.home && !a.home.page.closed)
    return { ready: !!(this.started && a?.contextId && open), tabs: a ? a.threads.size : 0 }
  }

  // account id → {contextId, home: the one chat page, threads: conversation → thread path,
  // current: the conversation the page shows, lastRenew, opening, renewing, dead}
  acct(accountId) {
    let a = this.accounts.get(accountId)
    if (!a) {
      a = { contextId: null, home: null, threads: new Map(), current: null, lastRenew: 0, opening: null }
      this.accounts.set(accountId, a)
    }
    return a
  }

  async closeHome(a) {
    const h = a.home
    a.home = null
    a.current = null
    if (!h) return
    h.page.close()
    if (!this.started) return
    const { browser } = await this.started.catch(() => ({}))
    await browser?.send("Target.closeTarget", { targetId: h.targetId }).catch(() => {})
  }

  // Drops the account's whole browser context: its cookies, storage and its page.
  async closeAccount(accountId) {
    const a = this.accounts.get(accountId)
    if (!a) return
    await this.closeHome(a)
    a.threads.clear()
    if (a.contextId) {
      const { browser } = await this.start()
      await browser.send("Target.disposeBrowserContext", { browserContextId: a.contextId }).catch(() => {})
    }
    a.contextId = null
  }

  // Forgets one conversation's thread: its next message starts a new thread with the whole history.
  async closeTab(accountId, key = "") {
    const a = this.accounts.get(accountId)
    if (!a) return
    a.threads.delete(key)
    if (a.current === key) a.current = null
  }

  async setCookies(browser, contextId, cookies, expires) {
    const now = Date.now() / 1000
    const secure = this.site.startsWith("https:")
    for (const [name, value] of Object.entries(cookies || {})) {
      if (!value) continue
      const e = Number(expires?.[name])
      const at = Number.isFinite(e) && e > now + 3600 ? e : now + 7 * 86400
      for (const domain of [`.${this.host}`, this.host]) {
        await browser.send("Storage.setCookies", {
          browserContextId: contextId,
          cookies: [{ name, value, domain, path: "/", secure, expires: at }],
        }).catch(() => {})
      }
    }
  }

  async waitReady(page, ms) {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if ((await page.js(READY_JS).catch(() => "")) === "ready") return true
      await sleep(80)
    }
    return false
  }

  // The account's browser context, created once and kept: a fresh context has to handshake
  // with the VM again (tens of seconds), a new tab in a kept one is ready in about a second.
  // Cookies are renewed every 10 minutes and written into the context.
  async context(account) {
    const a = this.acct(account.id)
    if (a.dead) {
      const err = a.dead
      a.dead = null
      await this.closeAccount(account.id)
      throw err
    }
    const { browser } = await this.start()
    const due = Date.now() - a.lastRenew > 600_000
    if (!a.contextId) {
      let { cookies, cookies_exp: exp } = account
      if (due) ({ cookies, exp } = await this.renewCookies(account, a, browser, cookies, exp))
      const ctx = await browser.send("Target.createBrowserContext", { disposeOnDetach: false })
      a.contextId = ctx.browserContextId
      await this.setCookies(browser, a.contextId, cookies, exp)
    } else if (due && !a.renewing) {
      // A kept page already has working cookies; refreshing them must not hold up the reply.
      const { cookies, cookies_exp: exp } = account
      a.renewing = this.renewCookies(account, a, browser, cookies, exp, { closeOnAuth: false })
        .finally(() => { a.renewing = null })
    }
    return a
  }

  // Renews cookies and writes them into the context when it already exists.
  // closeOnAuth: a first open closes the context at once; a refresh beside a live chat only marks it.
  async renewCookies(account, a, browser, cookies, exp, { closeOnAuth = true } = {}) {
    try {
      const r = await renewSession(this.site, cookies, exp, { fetchImpl: this.fetchImpl })
      a.lastRenew = Date.now()
      this.onCookies(account.id, r.cookies, r.cookies_exp, r.vm)
      if (a.contextId) await this.setCookies(browser, a.contextId, r.cookies, r.cookies_exp)
      return { cookies: r.cookies, exp: r.cookies_exp }
    } catch (err) {
      // Persist cookies Muse rotated even in a refusal: the next page load must not reuse
      // credentials the upstream has just revoked (muse2api v1.6.11).
      if (err.cookies) {
        this.onCookies(account.id, err.cookies, err.cookies_exp, err.vm)
        if (a.contextId) await this.setCookies(browser, a.contextId, err.cookies, err.cookies_exp).catch(() => {})
      }
      if (err instanceof AuthError) {
        if (!closeOnAuth) a.dead = err
        else await this.closeAccount(account.id)
        if (closeOnAuth) throw err
      }
      return { cookies: err.cookies || cookies, exp: err.cookies_exp || exp }
    }
  }

  async openTab(account, a) {
    const { browser, port } = await this.start()
    // The page starts loading before the debugger attaches, so a cold open overlaps the handshake.
    const { targetId } = await browser.send("Target.createTarget", {
      url: `${this.site}/thread/new`,
      browserContextId: a.contextId,
      background: true,
    })
    const page = await CDP.connect(`ws://127.0.0.1:${port}/devtools/page/${targetId}`, { timeoutMs: 180_000 })
    await Promise.all([
      page.send("Network.enable"),
      page.send("Page.enable"),
      page.send("Runtime.enable"),
      page.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {}),
    ])
    const readyBy = async (ms) => {
      const end = Date.now() + ms
      while (Date.now() < end) {
        await sleep(80)
        if ((await page.js(READY_JS).catch(() => "")) === "ready") return true
      }
      return false
    }
    if (await readyBy(this.loadMs)) return { page, targetId, used: false, at: Date.now() }
    const body = String((await page.js("document.body ? document.body.innerText.slice(0,1200) : ''").catch(() => "")) || "")
    // A VM that is still connecting gets one more window; anything else has already failed.
    if ((CONNECTING.test(body) || WARMING.test(body)) && (await readyBy(this.loadMs))) {
      return { page, targetId, used: false, at: Date.now() }
    }
    page.close()
    await browser.send("Target.closeTarget", { targetId }).catch(() => {})
    if (SIGNED_OUT.test(body.toLowerCase())) {
      await this.closeAccount(account.id)
      throw new AuthError("会话已被 muse.ai 登出，需要重新登录")
    }
    throw new GenerationError("muse.ai 页面加载超时（没出现聊天输入框）；未确认登录失效")
  }

  // The account's one chat page, kept open so its connection to the VM stays up: a new page or
  // a reload has to connect again, 10–40 s, where moving between threads inside it takes 0.5 s.
  async home(account) {
    const a = await this.context(account)
    const h = a.home
    if (h && !h.page.closed && (await h.page.js("!!document.querySelector('textarea')").catch(() => false))) return "kept"
    a.opening ??= (async () => {
      const lost = a.home ? (a.home.page.closed ? "lost:closed" : "lost:no-input") : ""
      await this.closeHome(a)
      a.home = await this.openTab(account, a)
      return lost ? `new(${lost})` : "new"
    })().finally(() => { a.opening = null })
    return a.opening
  }

  // Shows path in the page. Next.js's router keeps the page and its VM connection; a page
  // without it is loaded again. An existing thread counts as shown once its bubbles stop changing.
  async go(page, path) {
    const how = await page.js(`(function(p){
      var n = document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]').length;
      if (location.pathname === p) return (p === '/thread/new' && n) ? 'none' : 'here';
      var r = window.next && window.next.router;
      if (r && typeof r.push === 'function') { r.push(p); return 'router'; }
      return 'none';
    })(${JSON.stringify(path)})`).catch(() => "none")
    if (how === "none") await page.send("Page.navigate", { url: `${this.site}${path}` })
    const fresh = path === "/thread/new"
    const end = Date.now() + (how === "none" ? this.loadMs : 10_000)
    let last = -1
    let still = 0
    while (Date.now() < end) {
      await sleep(how === "here" ? 0 : 60)
      const s = JSON.parse((await page.js(`(function(){return JSON.stringify({p:location.pathname,
        ta:!!document.querySelector('textarea'),
        n:document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]').length})})()`).catch(() => "null")) || "null")
      if (!s || s.p !== path || !s.ta) continue
      if (fresh ? s.n === 0 : s.n > 0) {
        still = s.n === last ? still + 1 : 0
        last = s.n
        if (fresh || still >= 3) return (await this.waitReady(page, 15_000)) ? how : false
      }
    }
    return false
  }

  // Puts the page on this conversation's thread when it can continue there, otherwise on a new
  // thread. Returns {how, continues}: continues means only the latest message needs sending.
  async thread(a, page, conversation, continuing) {
    let why = await page.js(NEEDS_NAV_JS(true)).catch(() => "")
    if (why === "stop-button") {
      // a reply left running (the caller went away): stop it, keeping the page
      await page.js(STOP_JS).catch(() => {})
      for (let i = 0; i < 40 && why === "stop-button"; i++) {
        await sleep(100)
        why = await page.js(NEEDS_NAV_JS(true)).catch(() => "")
      }
    }
    if (why === "stop-button" || why === "stuck") {
      // a reply still running or a page that lost its VM: only a reload gets it back
      a.current = null
      await page.send("Page.navigate", { url: `${this.site}/thread/new` })
      if (!(await this.go(page, "/thread/new"))) throw new GenerationError("muse.ai 页面重新加载后没有就绪")
      return { how: `reset(${why})`, continues: false }
    }
    const path = conversation && a.threads.get(conversation)
    if (continuing && path) {
      const how = await this.go(page, path)
      const after = how && (await page.js(NEEDS_NAV_JS(true)).catch(() => ""))
      if (how && !after) {
        a.current = conversation
        return { how: how === "here" ? "same" : "back", continues: true }
      }
      a.threads.delete(conversation)
    }
    if (!(await this.go(page, "/thread/new"))) {
      await page.send("Page.navigate", { url: `${this.site}/thread/new` })
      if (!(await this.go(page, "/thread/new"))) throw new GenerationError("muse.ai 没能打开新对话")
    }
    a.current = conversation || null
    return { how: "new-thread", continues: false }
  }

  // The thread muse.ai gave this conversation once it answered, to come back to later.
  async remember(a, page, conversation) {
    if (!conversation) return
    const p = await page.js("location.pathname").catch(() => "")
    if (/^\/thread\/[^/]+$/.test(p) && p !== "/thread/new") a.threads.set(conversation, p)
  }

  async send(page, prompt) {
    await page.js(`(function(){var ta=document.querySelector('textarea');if(ta){ta.scrollIntoView({block:'center',inline:'nearest'});ta.focus();}})()`).catch(() => {})
    const rect = await page.js("(function(){var t=document.querySelector('textarea');if(!t)return null;var r=t.getBoundingClientRect();return JSON.stringify({x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)});})()")
    if (!rect) throw new GenerationError("找不到聊天输入框")
    const c = JSON.parse(rect)
    for (const type of ["mousePressed", "mouseReleased"]) {
      await page.send("Input.dispatchMouseEvent", { type, x: c.x, y: c.y, button: "left", clickCount: 1 })
    }
    const len = (await page.js(SETTER_JS(prompt))) || 0
    if (!len && prompt.length < 500) {
      await page.send("Input.insertText", { text: prompt })
      await page.js(SETTER_JS(prompt))
    }
    const end = Date.now() + 3000
    while (Date.now() < end) {
      if ((await page.js(SEND_BUTTON_JS)) === "clicked") return "clicked"
      await sleep(80)
    }
    for (const modifiers of [1, 0]) {
      for (const type of ["keyDown", "char", "keyUp"]) {
        const params = { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers }
        if (type === "char") Object.assign(params, { text: "\r", unmodifiedText: "\r" })
        await page.send("Input.dispatchKeyEvent", params)
      }
      await sleep(1000)
      if (await page.js("!(document.querySelector('textarea')||{value:''}).value").catch(() => false)) return "enter-sent"
    }
    return "not-sent"
  }

  async poll(page) {
    try {
      const d = JSON.parse((await page.js(POLL_JS)) || "{}")
      return {
        cnt: Number(d.cnt) || 0,
        txt: String(d.txt || "").trim(),
        stop: !!d.stop,
        media: Array.isArray(d.media) ? d.media : [],
        pending: !!d.pending,
      }
    } catch {
      return { cnt: 0, txt: "", stop: false, media: [], pending: false }
    }
  }

  // blob: URLs only exist in this browser. A client can render an https URL or a data URL.
  async replyMedia(page, media) {
    const items = []
    for (const m of media || []) {
      let url = String(m.src || "")
      if (url.startsWith("blob:")) {
        const read = `(async function(src){try{var r=await fetch(src);var b=await r.blob();if(!b.size||b.size>${6 << 20})return "";return await new Promise(function(res){var fr=new FileReader();fr.onload=function(){res(String(fr.result||""))};fr.onerror=function(){res("")};fr.readAsDataURL(b)})}catch(e){return ""}})(${JSON.stringify(url)})`
        url = String(await page.js(read, { awaitPromise: true, timeoutMs: 20_000 }).catch(() => "") || "")
      }
      if (url) items.push({ kind: m.kind, url })
    }
    return mediaMarkdown(items)
  }

  // Renews the account's session over HTTP and wakes its VM without a page. A 200 from wake
  // only means muse.ai took the request (muse2api 1.6.1): the session is read again for the
  // VM's state, RUNNING being the only proof it is up.
  async keepAlive(account) {
    const r = await renewSession(this.site, account.cookies, account.cookies_exp, { fetchImpl: this.fetchImpl })
    this.onCookies(account.id, r.cookies, r.cookies_exp, r.vm)
    let vmState = r.vmState
    if (r.vm && vmState !== "RUNNING") {
      await sleep(3000)
      vmState = (await renewSession(this.site, r.cookies, r.cookies_exp, { fetchImpl: this.fetchImpl, wakeVm: false }).catch(() => null))?.vmState || vmState
    }
    return { vmState }
  }

  // Opens a spare chat page ahead of the next new conversation. A conversation that already
  // Opens the account's page and lets it connect to the VM ahead of the first message.
  warm(account) {
    return this.home(account).then(() => true)
  }

  // A sign-in counts once the account has answered a short message, in a thread of its own.
  // The whole reply is waited for, so the page is free again afterwards.
  // Throws as chat does (AuthError, QuotaError, GenerationError).
  async verify(account) {
    try {
      let said = ""
      for await (const delta of this.chat(account, { full: VERIFY_PROMPT, last: VERIFY_PROMPT, turns: 1 }, { conversation: VERIFY })) said += delta
      if (!said.trim()) throw new GenerationError("测试消息没有得到回复")
    } finally {
      await this.closeTab(account.id, VERIFY).catch(() => {})
    }
  }

  // Yields text deltas for one conversation on the named account. prompt is {full, last}: last
  // is sent only when the conversation continues and the page can go back to its thread.
  // timing, when given, gets tabMs (getting the page ready) and firstMs (send → first text).
  async *chat(account, prompt, { conversation = "", continuing = false, signal, timing = {}, expectTools = false } = {}) {
    const t0 = Date.now()
    timing.how = await this.home(account)
    const a = this.accounts.get(account.id)
    const page = a.home.page
    try {
      await page.send("Page.bringToFront").catch(() => {})
      const { how, continues } = await this.thread(a, page, conversation, continuing)
      timing.how += `+${how}`
      const text = continues && prompt.last ? prompt.last : prompt.full
      timing.sent = text === prompt.full ? "full" : "last"
      timing.tabMs = Date.now() - t0
      const base = await this.poll(page)
      const seenMedia = new Set((base.media || []).map((m) => m.src))
      const sentHow = await this.send(page, text)
      if (sentHow === "not-sent") throw new GenerationError("消息没有发出去（输入框还在，发送按钮没有响应）")
      const sentAt = Date.now()
      const deadline = sentAt + this.chatTimeoutMs
      const firstBy = Math.min(deadline, sentAt + this.firstTokenMs)
      let sent = ""
      let last = null
      let changedAt = sentAt
      let got = false
      let lastNotice = sentAt
      let media = []
      let pendingSince = 0
      const takeMedia = (polled) => {
        if (polled.cnt <= base.cnt) return
        const fresh = (polled.media || []).filter((m) => m.src && !seenMedia.has(m.src))
        if (fresh.length) media = fresh
        if (polled.pending) pendingSince ||= Date.now()
      }
      // the bubble's whole final text goes in timing.text: what was streamed may carry restyling
      const flush = () => {
        timing.text = (last || "").replace(ZERO_WIDTH, "")
        const next = settle(sent, last || "", true)
        sent = next.sent
        return next.delta
      }
      const appendMedia = async () => {
        const extra = await this.replyMedia(page, media)
        if (extra) last = [last, extra].filter(Boolean).join("\n\n")
      }
      while (Date.now() < firstBy) {
        if (signal?.aborted) return
        await sleep(60)
        const polled = await this.poll(page)
        const { cnt, txt } = polled
        takeMedia(polled)
        const textNew = txt && !(cnt <= base.cnt && txt === base.txt)
        const mediaNew = cnt > base.cnt && (media.length || polled.pending)
        if (!textNew && !mediaNew) {
          if (Date.now() - lastNotice > 2000) {
            lastNotice = Date.now()
            const notice = String((await page.js(NOTICE_JS).catch(() => "")) || "")
            if (QUOTA_SPENT.test(notice)) {
              // the notice may stay on the page; a spent account opens a clean one when it is used again
              await this.closeHome(a)
              throw new QuotaError("muse.ai 说这个账号的使用额度用完了")
            }
          }
          if (Date.now() - sentAt > 14_000) {
            const tail = String((await page.js("document.body.innerText.slice(-500)").catch(() => "")) || "")
            if (STUCK.test(tail)) throw new GenerationError("云端 VM 连接超时（页面一直显示正在发送或正在连接）")
          }
          continue
        }
        if (textNew) {
          const { delta, sent: next } = settle(sent, txt)
          if (delta) {
            sent = next
            last = txt
            changedAt = Date.now()
            got = true
            timing.firstMs = Date.now() - sentAt
            await this.remember(a, page, conversation)
            yield delta
            break
          }
        }
        if (mediaNew) {
          got = true
          last = textNew ? txt : (last || "")
          changedAt = Date.now()
          timing.firstMs ??= Date.now() - sentAt
          break
        }
      }
      if (!got) {
        const body = String((await page.js("document.body.innerText").catch(() => "")) || "")
        if (PROMPT_TOO_LONG.test(body)) throw new PromptTooLongError("muse.ai 拒收了这条消息：内容过长")
        if (WARMING.test(body)) throw new GenerationError("muse.ai 这个账号的虚拟机还在预热，没有回答")
        throw new GenerationError("等待助手首字响应超时")
      }
      const quiet = expectTools ? this.quietMs : this.shortQuietMs
      let wasStop = null
      while (Date.now() < deadline) {
        if (signal?.aborted) return
        await sleep(60)
        const polled = await this.poll(page)
        const { txt, stop } = polled
        takeMedia(polled)
        // The quiet window starts when the page says generation ended, not at the last text change:
        // a long silence while Stop is visible must not make the first poll without it final.
        if (stop !== wasStop) {
          wasStop = stop
          if (!stop) changedAt = Date.now()
        }
        const waitingMedia = polled.cnt > base.cnt && polled.pending && Date.now() - (pendingSince || Date.now()) < 20_000
        if (txt && txt !== last) {
          const { delta, sent: next } = settle(sent, txt)
          sent = next
          if (delta) yield delta
          last = txt
          changedAt = Date.now()
        } else if (!waitingMedia && (txt || media.length) && Date.now() - changedAt >= (stop ? this.stopQuietMs : quiet)) {
          await appendMedia()
          await this.remember(a, page, conversation)
          const tail = flush()
          if (tail) yield tail
          return
        }
      }
      throw new GenerationError("等待助手回复超时")
    } catch (err) {
      // A failed turn can leave the kept page disconnected from its VM while textarea stays in the DOM;
      // drop it so the next request opens a fresh page. PromptTooLongError means the page itself is healthy.
      if (!(err instanceof PromptTooLongError)) await this.closeHome(a).catch(() => {})
      throw err
    }
  }
}
