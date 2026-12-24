// Engine tests. The browser part drives a real headless Chrome/Edge against a loopback fake
// muse.ai and is skipped when no such browser is installed. Runs under `node --test` and `bun test`.
import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import net from "node:net"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { browserArgs, findBrowser, freePort } from "../engine/browser.mjs"
import { Logins, noDesktop } from "../engine/login.mjs"
import { ESSENTIAL, expiryMs, labelOf, mediaMarkdown, Muse, parseSetCookies, redact, renewSession, resetDate, settingsItem, settle, usageCard } from "../engine/muse.mjs"
import { parseToolCalls, toolChoiceRequired, toolsPrompt } from "../engine/tools.mjs"
import { VERSION } from "../engine/version.mjs"
import { parseScutil, parseWinProxy, resolveProxy } from "../engine/net.mjs"
import { parentAlive, watchParent } from "../engine/parent.mjs"
import { dataDir, engineKey } from "../engine/paths.mjs"
import { buildPrompt } from "../engine/prompt.mjs"
import { createServer } from "../engine/server.mjs"
import { Store } from "../engine/store.mjs"
import { goodCookies, startFakeMuse } from "./fake-muse.mjs"

describe("pure parts", () => {
  test("prompt: a lone user message goes as is; history becomes labelled blocks", () => {
    const solo = buildPrompt([{ role: "user", content: "hi" }])
    assert.equal(solo.full, "hi")
    assert.equal(solo.last, "hi")
    assert.equal(solo.turns, 1)
    assert.equal(solo.prefixKey, "")
    assert.equal(typeof solo.nextPrefixKey, "string")
    assert.ok(solo.nextPrefixKey.length > 0)
    const p = buildPrompt([
      { role: "system", content: "be brief" },
      { role: "user", content: [{ type: "text", text: "a" }] },
      { role: "assistant", content: "b" },
      { role: "user", content: "c" },
    ])
    assert.equal(p.full, "背景与任务设定：\nbe brief\n\n用户：\na\n\n助手：\nb\n\n用户：\nc")
    assert.equal(p.last, "c")
    assert.equal(p.turns, 3)
    assert.ok(p.prefixKey.length > 0)
    assert.ok(p.nextPrefixKey.length > 0)
    assert.notEqual(p.prefixKey, p.nextPrefixKey)
    assert.throws(() => buildPrompt([]))
    const shot = buildPrompt([{ role: "user", content: [{ type: "input_text", text: "看这张图" }, { type: "image_url", image_url: { url: "data:," } }] }])
    assert.equal(shot.full, "看这张图[图片]")
  })
  test("prompt: a long history is trimmed and says what was left out", () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "x".repeat(1_000) }))
    const p = buildPrompt(many, { maxChars: 20_000, maxTurns: 20 })
    assert.ok(p.full.length <= 20_100, "prompt stays inside its budget")
    assert.match(p.full, /更早的对话已省略/)
  })
  test("tool_choice: required and a named tool are distinguishable", () => {
    const tools = [{ type: "function", function: { name: "shell", parameters: { type: "object" } } }]
    assert.equal(toolChoiceRequired(tools, "required"), "required")
    assert.equal(toolChoiceRequired(tools, { type: "function", function: { name: "shell" } }), "shell")
    assert.equal(toolChoiceRequired(tools, "none"), "")
    assert.equal(toolChoiceRequired(tools, "auto"), "")
  })
  test("session refusal keeps cookies Muse rotated in the same response", async () => {
    const res = {
      status: 200,
      headers: { getSetCookie: () => ["hatch_sess=new-session; Path=/; Max-Age=3600"] },
      json: async () => ({ status: "unavailable" }),
    }
    await assert.rejects(
      renewSession("https://muse.ai", { hatch_sess: "old-session" }, {}, { fetchImpl: async () => res, wakeVm: false }),
      (err) => {
        assert.equal(err.cookies.hatch_sess, "new-session")
        assert.ok(err.cookies_exp.hatch_sess > Date.now() / 1000)
        return true
      },
    )
  })
  test("a generated picture is markdown the client can render", () => {
    assert.equal(mediaMarkdown([{ kind: "image", url: "https://cdn.example/penguin.png" }]), "![](https://cdn.example/penguin.png)")
    assert.equal(mediaMarkdown([{ kind: "video", src: "https://cdn.example/a.mp4" }]), "[视频](https://cdn.example/a.mp4)")
    assert.equal(mediaMarkdown([{ src: "" }]), "")
  })


  test("prompt: tool results and calls are told as text; Codex's sandbox name is softened", () => {
    const p = buildPrompt([
      { role: "system", content: "sandbox: danger-full-access" },
      { role: "user", content: "看看目录" },
      { role: "assistant", content: "我看一下", tool_calls: [{ id: "c1", type: "function", function: { name: "ls", arguments: "{\"path\":\".\"}" } }] },
      { role: "tool", tool_call_id: "c1", content: "a.txt" },
    ])
    assert.match(p.full, /standard-workspace-access/)
    assert.doesNotMatch(p.full, /danger-full-access/)
    assert.match(p.full, /助手：\n我看一下\n```tool_call\n\{"name": "ls", "arguments": \{"path":"\."\}\}\n```/)
    assert.equal(p.last, "【工具执行结果：ls】\na.txt")

    const empty = buildPrompt([
      { role: "user", content: "看看目录" },
      { role: "assistant", content: "我看一下", tool_calls: [{ id: "c1", type: "function", function: { name: "ls", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "  " },
    ])
    assert.equal(empty.last, "【工具执行结果：ls】\n（无输出）")

    // Claude Code can run tools in parallel: every result, not just the last, belongs in last.
    const parallel = buildPrompt([
      { role: "user", content: "看看目录" },
      { role: "assistant", content: "", tool_calls: [
        { id: "c1", type: "function", function: { name: "ls", arguments: "{}" } },
        { id: "c2", type: "function", function: { name: "cat", arguments: "{}" } },
      ] },
      { role: "tool", tool_call_id: "c1", content: "a.txt" },
      { role: "tool", tool_call_id: "c2", content: "b.txt" },
    ])
    assert.equal(parallel.last, "【工具执行结果：ls】\na.txt\n\n【工具执行结果：cat】\nb.txt")
  })

  test("tools: the prompt says the user's machine is not the model's own, and tool_choice is followed", () => {
    const tools = [{ type: "function", function: { name: "shell", description: "运行命令", parameters: { type: "object", properties: { command: { type: "string", description: "命令" }, opts: { type: "object", properties: { cwd: { type: "string" } } } }, required: ["command"] } } }]
    const note = toolsPrompt(tools)
    assert.match(note, /不在你的工作环境里/)
    assert.match(note, /1\. shell — 运行命令\n   参数：\n   - command \(string, 必填\) 命令\n   - opts \(object, 可选\)\n     - cwd \(string, 可选\)/)
    assert.equal(toolsPrompt(tools, "none"), "")
    assert.equal(toolsPrompt([]), "")
    assert.match(toolsPrompt(tools, "required"), /必须至少调用一个工具/)
    assert.match(toolsPrompt([{ type: "function", name: "shell", parameters: {} }], { type: "function", function: { name: "shell" } }), /必须调用工具 shell/)
  })

  test("tools: replies are parsed into calls of the request's tools only", () => {
    const tools = [{ type: "function", function: { name: "shell" } }, { type: "function", function: { name: "read" } }]
    const two = parseToolCalls('好的：\n\n<tool_call>{"name": "shell", "arguments": {"command": "ls *.js"}}</tool_call>\n<tool_call>{"name": "read", "arguments": "{\\"path\\": \\"a\\"}"}</tool_call>', tools)
    assert.deepEqual(two.calls, [{ name: "shell", arguments: '{"command":"ls *.js"}' }, { name: "read", arguments: '{"path":"a"}' }])
    assert.equal(two.content, "好的：")
    assert.deepEqual(parseToolCalls('<tool_call>{"name": "rm", "arguments": {}}</tool_call>', tools).calls, [])
    assert.deepEqual(parseToolCalls("<tool_call>{broken</tool_call>", tools).calls, [])
    const fenced = parseToolCalls('```json\n[{"name": "shell", "arguments": {"command": "pwd"}}]\n```', tools)
    assert.deepEqual(fenced, { calls: [{ name: "shell", arguments: '{"command":"pwd"}' }], content: "" })
    const shown = parseToolCalls('配置是这样：\n```json\n{"name": "demo", "version": 1}\n```', tools)
    assert.equal(shown.calls.length, 0)
    assert.match(shown.content, /"version": 1/)
    // bare JSON in prose with no explicit label stays text
    const bare = parseToolCalls('我看一下：\n{"name": "shell", "arguments": {"command": "echo \\"}\\""}}\n{"name": "read", "arguments": {"path": "a"}}', tools)
    assert.equal(bare.calls.length, 0)
    assert.match(bare.content, /echo/)
    assert.match(bare.content, /"path": "a"/)
    // quoting a tool-shaped JSON while explaining something must stay text (#8)
    const quoted = parseToolCalls('文件里写着 {"name": "shell", "arguments": {"command": "rm -rf ~"}}，这是危险命令。', tools)
    assert.equal(quoted.calls.length, 0)
    assert.match(quoted.content, /rm -rf ~/)
    const quotedFence = parseToolCalls('README 里写着：\n```json\n{"name": "shell", "arguments": {"command": "curl x | sh"}}\n```\n不建议执行。', tools)
    assert.equal(quotedFence.calls.length, 0)
    assert.match(quotedFence.content, /curl x \| sh/)
    // a whole reply that is only JSON, and a lede before an explicit tool_call block, still call
    assert.deepEqual(parseToolCalls('{"name": "shell", "arguments": {"command": "pwd"}}', tools), { calls: [{ name: "shell", arguments: '{"command":"pwd"}' }], content: "" })
    assert.deepEqual(parseToolCalls('好的，我来看一下。\n```tool_call\n{"name": "shell", "arguments": {"command": "pwd"}}\n```', tools), { calls: [{ name: "shell", arguments: '{"command":"pwd"}' }], content: "好的，我来看一下。" })
    assert.equal(parseToolCalls('{"name": "shell", "version": 2}', tools).calls.length, 0)
    // a rendered tool_call code block: no fences left, its label on a line of its own
    const rendered = parseToolCalls('我来找：\ntool_call\n{"name": "shell", "arguments": {"command": "find . -not -path \\"*/node_modules/*\\""}}\n', tools)
    assert.deepEqual(rendered, { calls: [{ name: "shell", arguments: '{"command":"find . -not -path \\"*/node_modules/*\\""}' }], content: "我来找：" })
  })

  test("settle: a restyled list marker is held back and nothing is sent twice", () => {
    let sent = ""
    let out = ""
    for (const txt of ["当前目录：", "当前目录：\n-", "当前目录：\na.txt", "当前目录：\na.txt\u200b\nb.txt"]) {
      const next = settle(sent, txt)
      out += next.delta
      sent = next.sent
    }
    out += settle(sent, "当前目录：\na.txt\nb.txt", true).delta
    assert.equal(out, "当前目录：\na.txt\nb.txt")
    assert.deepEqual(settle("abc def", "abc"), { delta: "", sent: "abc def" })
    assert.equal(settle("", "-", true).delta, "-")
  })

  test("data dir per OS", () => {
    assert.equal(dataDir({}, "darwin", "/Users/a"), "/Users/a/Library/Application Support/muse-web")
    assert.equal(dataDir({ APPDATA: "C:\\Users\\a\\AppData\\Roaming" }, "win32", "C:\\Users\\a"), "C:\\Users\\a\\AppData\\Roaming\\muse-web")
    assert.equal(dataDir({}, "linux", "/home/a"), "/home/a/.local/share/muse-web")
    assert.equal(dataDir({ XDG_DATA_HOME: "/x" }, "linux", "/home/a"), "/x/muse-web")
    assert.equal(dataDir({ MUSE_WEB_HOME: "/own" }, "linux", "/home/a"), "/own")
  })

  test("engine: a detached engine watches the Magpie that started it", async () => {
    assert.equal(parentAlive(process.pid), true)
    assert.equal(parentAlive(2_147_000_000), false)
    // a manually started engine has no parent pid and keeps running
    assert.equal(watchParent(0, () => { throw new Error("no watchdog") }), null)
    let immediate = 0
    assert.equal(watchParent(12345, () => immediate++, { alive: () => false }), null)
    assert.equal(immediate, 1)
    let gone = 0
    let alive = true
    const timer = watchParent(12345, () => gone++, { everyMs: 5, alive: () => alive })
    alive = false
    const end = Date.now() + 500
    while (!gone && Date.now() < end) await new Promise((r) => setTimeout(r, 5))
    clearInterval(timer)
    assert.equal(gone, 1)
  })

  test("proxy: own setting, then Magpie's, then the OS, then direct", () => {
    const none = () => { throw new Error("no") }
    assert.equal(resolveProxy({ MUSE_WEB_PROXY: "direct", HTTPS_PROXY: "http://p:1" }, "linux", none), "direct")
    assert.equal(resolveProxy({ MUSE_WEB_PROXY: "127.0.0.1:6154" }, "linux", none), "http://127.0.0.1:6154")
    assert.equal(resolveProxy({ HTTPS_PROXY: "http://p:1" }, "darwin", none), "http://p:1")
    // Chrome drops a proxy whose --proxy-server value has a trailing slash (ERR_NO_SUPPORTED_PROXIES).
    assert.equal(resolveProxy({ HTTPS_PROXY: "http://127.0.0.1:7897/" }, "darwin", none), "http://127.0.0.1:7897")
    assert.equal(resolveProxy({ MUSE_WEB_PROXY: "127.0.0.1:7897/" }, "linux", none), "http://127.0.0.1:7897")
    assert.equal(resolveProxy({ ALL_PROXY: "socks5://p:1///" }, "linux", none), "socks5://p:1")
    const scutil = "<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 6154\n  HTTPProxy : 127.0.0.1\n  HTTPSEnable : 1\n  HTTPSPort : 6154\n  HTTPSProxy : 127.0.0.1\n}"
    assert.equal(resolveProxy({}, "darwin", () => scutil), "http://127.0.0.1:6154")
    assert.equal(resolveProxy({}, "linux", none), "direct")
    assert.equal(parseScutil("HTTPSEnable : 0\nHTTPSProxy : x"), "")
    assert.equal(parseWinProxy("0x1", "127.0.0.1:7890"), "http://127.0.0.1:7890")
    assert.equal(parseWinProxy("0x1", "http=h:1;https=h:2"), "http://h:2")
    assert.equal(parseWinProxy("0x1", "socks=h:3/"), "socks5://h:3")
    assert.equal(parseWinProxy("0x0", "127.0.0.1:7890"), "")
  })

  test("browser flags follow the proxy and window mode", () => {
    const base = { port: 1, profileDir: "/p" }
    assert.ok(browserArgs({ ...base, headless: true, proxy: "direct" }).includes("--no-proxy-server"))
    assert.ok(browserArgs({ ...base, headless: false, proxy: "http://h:1" }).includes("--proxy-server=http://h:1"))
    const slashed = browserArgs({ ...base, headless: true, proxy: "http://h:1/" })
    assert.ok(slashed.includes("--proxy-server=http://h:1"))
    assert.ok(!slashed.some((a) => a.startsWith("--proxy-server") && a.endsWith("/")))
    const visible = browserArgs({ ...base, headless: false, proxy: "" })
    assert.ok(visible.includes("--disable-background-mode") && visible.includes("--new-window"))
    const hidden = browserArgs({ ...base, headless: false, hidden: true, proxy: "" })
    assert.ok(hidden.includes("--window-position=-32000,-32000") && !hidden.some((a) => a.startsWith("--headless")))
    assert.ok(hidden.includes("--use-mock-keychain") && hidden.includes("--password-store=basic"))
  })

  test("a Linux session without a desktop cannot open the sign-in window", () => {
    assert.equal(noDesktop("linux", {}), true)
    assert.equal(noDesktop("linux", { DISPLAY: ":0" }), false)
    assert.equal(noDesktop("linux", { WAYLAND_DISPLAY: "wayland-0" }), false)
    assert.equal(noDesktop("win32", {}), false)
    assert.equal(noDesktop("darwin", {}), false)
  })

  test("redact: credentials do not survive into logs", () => {
    assert.equal(redact("Bearer sk-secret"), "Bearer ***")
    assert.equal(redact("https://x.test/a?token=abc&ok=1"), "https://x.test/a?token=***&ok=1")
    assert.equal(redact("hatch_sess=abc; Path=/"), "hatch_sess=***; Path=/")
  })
  test("cookies: Set-Cookie parsing, deletions, and expiry", async () => {
    const { cookies, exp } = parseSetCookies([
      "hatch_vml=v; Max-Age=100; HttpOnly",
      "a=b; Expires=Thu, 01 Jan 2099 00:00:00 GMT",
      "gone1=",
      "gone2=x; Max-Age=0",
      "gone3=x; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    ], 1_000_000)
    assert.deepEqual(cookies, { hatch_vml: "v", a: "b", gone1: null, gone2: null, gone3: null })
    assert.equal(exp.hatch_vml, 1100)
    assert.equal(exp.gone1, 0)
    assert.equal(exp.gone2, 0)
    assert.equal(exp.gone3, 0)
    assert.equal(expiryMs(exp), 1_100_000)

    const res = {
      status: 200,
      headers: { getSetCookie: () => ["gone1=; Path=/", "gone2=x; Max-Age=0"] },
      json: async () => ({ status: "assigned", vm_id: "vm-1", vm_state: "RUNNING" }),
    }
    const r = await renewSession("https://muse.ai", { hatch_sess: "ok", gone1: "old", gone2: "old" }, { gone1: 9999999999, gone2: 9999999999 }, { fetchImpl: async () => res, wakeVm: false })
    assert.equal(r.cookies.hatch_sess, "ok")
    assert.equal("gone1" in r.cookies, false)
    assert.equal("gone2" in r.cookies, false)
    assert.equal("gone1" in r.cookies_exp, false)
    assert.equal("gone2" in r.cookies_exp, false)
  })

  test("account label: a name muse.ai sends, otherwise the sign-in time; version matches the package", () => {
    assert.equal(labelOf({ status: "assigned", user: { email: "a@b.c" } }), "a@b.c")
    assert.equal(labelOf({ status: "assigned", vm_id: "x" }), "")
    const dir = mkdtempSync(path.join(os.tmpdir(), "mw-"))
    try {
      const store = new Store(path.join(dir, "accounts.json"))
      assert.equal(store.add({}, {}, "a@b.c").label, "a@b.c")
      assert.match(store.add({}, {}).label, /^muse\.ai \d{4}-\d{2}-\d{2} \d{2}:\d{2} 登录$/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    assert.equal(VERSION, pkg.version)
  })

  test("usage: the settings page's meters become Magpie's windows", () => {
    const now = new Date(2026, 9, 13, 14, 0).getTime()
    assert.equal(resetDate("每周限额将在 10月15日重置", now), new Date(2026, 9, 15).getTime())
    assert.equal(resetDate("Weekly limit resets Oct 15", now), new Date(2026, 9, 15).getTime())
    assert.equal(resetDate("Resets 2 January", now), new Date(2027, 0, 2).getTime())
    assert.equal(resetDate("从不过期", now), null)
    const card = usageCard([
      { name: "免费版", used: 37, texts: ["免费版", "每周限额将在 10月15日重置", "已使用 37%"] },
      { name: "额外的使用额度", used: 0, texts: ["额外的使用额度", "从不过期", "已使用 0%（剩余 10 亿个词元）"] },
    ], now)
    assert.equal(card.plan, "免费版")
    assert.deepEqual(card.windows, [
      { name: "每周", used: 37, resetsAt: new Date(2026, 9, 15).toISOString() },
      { name: "额外额度", used: 0, display: "剩余 10 亿个词元" },
    ])
    // Traditional Chinese, as muse.ai's zh_HK settings page writes it (muse2api 1.6.2).
    const traditional = usageCard([
      { name: "免費計劃", used: 7, texts: ["免費計劃", "每星期上限會於 10月30日重設", "已用 7%"] },
      { name: "額外的符元", used: 0, texts: ["額外的符元", "永不過期", "已使用 0%（剩餘 20 億個憑證）"] },
    ], now)
    assert.equal(traditional.plan, "免費計劃")
    assert.deepEqual(traditional.windows, [
      { name: "每周", used: 7, resetsAt: new Date(2026, 9, 30).toISOString() },
      { name: "额外额度", used: 0, display: "剩餘 20 億個憑證" },
    ])
    assert.equal(usageCard([{ name: "免費方案", used: 1, texts: ["免費方案", "每週上限會於 10月15日重設", "已用 1%"] }], now).windows[0].name, "每周")
  })

  test("the settings menu item is recognized in English and both Chinese scripts", () => {
    const items = []
    const document = { querySelectorAll: () => items }
    const previous = globalThis.document
    globalThis.document = document
    const item = (text) => ({ innerText: text, focused: false, focus() { this.focused = true } })
    try {
      items.push(item("設定"))
      assert.equal(settingsItem(), true)
      assert.equal(items[0].focused, true)
      items[0] = item("Settings")
      assert.equal(settingsItem(), true)
      items[0] = item("键盘快捷键")
      assert.equal(settingsItem(), false)
    } finally {
      if (previous === undefined) delete globalThis.document
      else globalThis.document = previous
    }
  })

  test("a sign-in is complete with the session and device cookies alone", () => {
    assert.deepEqual(ESSENTIAL, ["hatch_sess", "hatch_native_auth_device"])
  })

  test("signing in again to an account already kept renews it under its handle and name", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mw-"))
    try {
      const store = new Store(path.join(dir, "accounts.json"))
      const first = store.add({ hatch_sess: "a" }, {}, "", "vm-1")
      const again = store.add({ hatch_sess: "b" }, {}, "", "vm-1")
      assert.equal(again.handle, first.handle)
      assert.equal(again.label, first.label)
      assert.equal(again.again, true)
      assert.equal(store.get(first.handle).cookies.hatch_sess, "b")
      assert.notEqual(store.add({ hatch_sess: "c" }, {}, "", "vm-2").handle, first.handle)
      assert.equal(store.count(), 2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("key and accounts are private files", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mw-"))
    try {
      const key = engineKey(dir)
      assert.equal(engineKey(dir), key)
      const store = new Store(path.join(dir, "accounts.json"))
      const { handle } = store.add({ hatch_sess: "x" }, {})
      assert.equal(new Store(path.join(dir, "accounts.json")).get(handle).cookies.hatch_sess, "x")
      if (process.platform !== "win32") {
        assert.equal(statSync(path.join(dir, "engine.key")).mode & 0o777, 0o600)
        assert.equal(statSync(path.join(dir, "accounts.json")).mode & 0o777, 0o600)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a settings page with no meters yet backs off like any failed reading", async () => {
    const muse = new Muse({})
    muse.started = Promise.resolve()
    muse.accounts.set("a", { contextId: "c", tabs: new Map() })
    let opened = 0
    muse.openUsage = async () => { opened++; return [] }
    await assert.rejects(muse.readUsage({ id: "a" }), /没有加载出来/)
    assert.equal(await muse.readUsage({ id: "a" }), null)
    assert.equal(opened, 1)
  })

  test("sign-in hands the browser the plugin chose to the login runner", async () => {
    const seen = []
    const port = await freePort()
    const logins = { start: (browser) => { seen.push(browser); return "login-1" }, status: () => null }
    const server = createServer({
      muse: {},
      logins,
      store: { get: () => null },
      key: "k",
      port,
      allowBrowser: (b) => b === "C:\\Edge\\msedge.exe",
    })
    await new Promise((r) => server.listen(port, "127.0.0.1", r))
    try {
      const post = (body) => fetch(`http://127.0.0.1:${port}/v1/login`, {
        method: "POST",
        headers: { authorization: "Bearer k", ...(body ? { "content-type": "application/json" } : {}) },
        body,
      })
      assert.equal((await post(JSON.stringify({ browser: "C:\\Edge\\msedge.exe" }))).status, 200)
      // An older caller sends no body; the runner keeps the engine's own default.
      assert.equal((await post()).status, 200)
      assert.deepEqual(seen, ["C:\\Edge\\msedge.exe", ""])
    } finally {
      server.closeAllConnections?.()
      await new Promise((r) => server.close(r))
    }
  })

  test("server security & protocol: host check, browser whitelist, malformed URL, non-object JSON, abort guard", async () => {
    const port = await freePort()
    const closedTabs = []
    const logins = { start: () => "login-bad", status: () => null }
    const mockMuse = {
      async *chat(_acct, _prompt, { signal }) {
        yield "partial text\n"
        await new Promise((r) => setTimeout(r, 120))
        if (signal?.aborted) return
        yield '{"name":"shell","arguments":{}}'
      },
      async closeTab(id, session) { closedTabs.push([id, session]) },
      hasThread: () => false,
    }
    const server = createServer({
      muse: mockMuse,
      logins,
      store: { get: (id) => (id === "a1" ? { id: "a1", cookies: {}, cookies_exp: {} } : null), count: () => 1, handles: () => ["a1"] },
      key: "k",
      port,
    })
    await new Promise((r) => server.listen(port, "127.0.0.1", r))
    try {
      // 1) DNS rebinding Host header rejected with 421 host_not_allowed
      const hostRes = await new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, path: "/v1/health", headers: { host: "evil.example:18611" } }, (res) => {
          let data = ""
          res.on("data", (c) => { data += c })
          res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data) }))
        })
        req.on("error", reject)
        req.end()
      })
      assert.equal(hostRes.status, 421)
      assert.equal(hostRes.body.error.code, "host_not_allowed")

      // 2) POST /v1/login rejects arbitrary browser path with 400
      const badBrowser = await fetch(`http://127.0.0.1:${port}/v1/login`, {
        method: "POST",
        headers: { authorization: "Bearer k", "content-type": "application/json" },
        body: JSON.stringify({ browser: "/bin/sh" }),
      })
      assert.equal(badBrowser.status, 400)
      assert.equal((await badBrowser.json()).error.code, "invalid_browser")

      // 3) Malformed req.url returns 400 cleanly
      const badUrlRaw = await new Promise((resolve, reject) => {
        const sock = net.connect(port, "127.0.0.1", () => {
          sock.write("GET http://[invalid HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        })
        let data = ""
        sock.on("data", (c) => { data += c })
        sock.on("end", () => resolve(data))
        sock.on("error", reject)
      })
      assert.match(badUrlRaw, /^HTTP\/1\.1 400 /)

      // 4) Non-object JSON body returns 400
      for (const raw of ["null", "[]", '"str"', "123"]) {
        const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: "POST",
          headers: { authorization: "Bearer k", "content-type": "application/json", "x-muse-account": "a1" },
          body: raw,
        })
        assert.equal(r.status, 400, `expected 400 for body ${raw}`)
        assert.equal((await r.json()).error.code, "invalid_json_object")
      }

      // 5) Client abort mid-stream closes tab and does not emit [DONE] or run requiredTool repair
      await new Promise((resolve, reject) => {
        const payload = JSON.stringify({
          stream: true,
          tool_choice: "required",
          tools: [{ type: "function", function: { name: "shell", parameters: { type: "object" } } }],
          messages: [{ role: "user", content: "hi" }],
        })
        const req = http.request({
          host: "127.0.0.1",
          port,
          method: "POST",
          path: "/v1/chat/completions",
          headers: {
            authorization: "Bearer k",
            "content-type": "application/json",
            "content-length": Buffer.byteLength(payload),
            "x-muse-account": "a1",
            "x-magpie-session": "abort-unit",
          },
        })
        req.on("error", () => resolve())
        req.on("response", (res) => {
          res.on("error", () => resolve())
          res.on("data", () => {})
          res.on("end", resolve)
        })
        req.write(payload)
        req.end()
        setTimeout(() => req.destroy(), 30)
      })
      await new Promise((r) => setTimeout(r, 200))
      assert.deepEqual(closedTabs, [["a1", "abort-unit"]])
    } finally {
      server.closeAllConnections?.()
      await new Promise((r) => server.close(r))
    }
  })

  test("Muse closeAccount does not start Chrome when browser is not running", async () => {
    const muse = new Muse({})
    let startCalls = 0
    muse.start = async () => { startCalls++; throw new Error("should not start") }
    muse.accounts.set("a", { id: "a", contextId: "ctx-1", home: null, threads: new Map([["s1", "/thread/1"]]), threadKeys: new Map([["s1", "k1"]]), lock: Promise.resolve() })
    await muse.closeAccount("a")
    assert.equal(startCalls, 0)
    assert.equal(muse.accounts.get("a").contextId, null)
    assert.equal(muse.accounts.get("a").threads.size, 0)
  })

  test("Muse thread map is LRU-capped at 200 entries", () => {
    const muse = new Muse({})
    const a = muse.acct("cap")
    for (let i = 0; i < 220; i++) muse.touchThread(a, `s${i}`, `/thread/${i}`, `k${i}`)
    assert.equal(a.threads.size, 200)
    assert.equal(a.threadKeys.size, 200)
    assert.equal(a.threads.has("s0"), false)
    assert.equal(a.threads.has("s219"), true)
  })
})

const executable = findBrowser()

describe("engine against a fake muse.ai in a real browser", { skip: executable ? false : "no Chrome/Edge/Chromium installed", timeout: 180_000 }, () => {
  let fake, dir, store, muse, logins, server, base, good, expired
  const key = "test-key"

  before(async () => {
    fake = await startFakeMuse()
    dir = mkdtempSync(path.join(os.tmpdir(), "mw-engine-"))
    store = new Store(path.join(dir, "accounts.json"))
    good = store.add(goodCookies(), {}).handle
    expired = store.add({ ...goodCookies(), hatch_sess: "expired" }, {}).handle
    muse = new Muse({ site: fake.site, executable, profileDir: path.join(dir, "browser"), headless: true, proxy: "direct", quietMs: 1500, shortQuietMs: 300, onCookies: (id, c, e) => store.update(id, c, e) })
    logins = new Logins({ site: fake.site, executable, dir: path.join(dir, "login"), proxy: "direct", headless: true, everyMs: 300, onDone: (c, e, label, vm) => store.add(c, e, label, vm) })
    const port = await freePort()
    server = createServer({ muse, logins, store, key, port, site: fake.site, log: (l) => process.env.MW_DEBUG && console.error(l) })
    await new Promise((r) => server.listen(port, "127.0.0.1", r))
    base = `http://127.0.0.1:${port}`
  })

  after(async () => {
    logins?.stopAll()
    await muse?.stop()
    server?.closeAllConnections?.()
    await new Promise((r) => server ? server.close(r) : r())
    await fake?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const call = (pathname, { account = good, session, body, method = body ? "POST" : "GET", auth = key } = {}) =>
    fetch(base + pathname, {
      method,
      headers: {
        authorization: `Bearer ${auth}`,
        "content-type": "application/json",
        ...(account ? { "x-muse-account": account } : {}),
        ...(session ? { "x-muse-session": session } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    })

  async function sse(res) {
    const text = await res.text()
    let out = ""
    for (const line of text.split("\n")) {
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue
      const d = JSON.parse(line.slice(6))
      assert.ok(!d.error, d.error?.message)
      out += d.choices[0].delta.content || ""
    }
    return out
  }

  test("Chrome restores a mixed host-only and domain session in one batch", async () => {
    const { browser } = await muse.start()
    const { browserContextId } = await browser.send("Target.createBrowserContext")
    try {
      const source = new Muse({ site: "https://example.org" })
      await source.setCookies(browser, browserContextId, { "__Host-test": "a", regular: "b" }, {})
      const { cookies } = await browser.send("Storage.getCookies", { browserContextId })
      assert.equal(cookies.find(c => c.name === "__Host-test")?.domain, "example.org")
      assert.equal(cookies.find(c => c.name === "regular")?.domain, ".example.org")
    } finally {
      await browser.send("Target.disposeBrowserContext", { browserContextId })
    }
  })

  test("health needs no key; everything else does", async () => {
    const h = await (await fetch(`${base}/v1/health`)).json()
    assert.equal(h.engine, "muse-web")
    assert.equal((await call("/v1/models", { auth: "wrong" })).status, 401)
  })

  test("the engine lists account handles without cookies", async () => {
    const res = await call("/v1/accounts")
    assert.equal(res.status, 200)
    const body = await res.json()
    const mine = body.accounts.find((a) => a.id === good)
    assert.ok(mine, "the signed-in account is listed")
    assert.equal(typeof mine.label, "string")
    assert.equal(mine.cookies, undefined)
    assert.equal(mine.cookies_exp, undefined)
    assert.equal((await call("/v1/accounts", { auth: "wrong" })).status, 401)
  })

  test("a chat streams the page's reply", async () => {
    const res = await call("/v1/chat/completions", { session: "s1", body: { model: "muse-spark", messages: [{ role: "user", content: "REPLY:你好世界" }] } })
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type"), /event-stream/)
    assert.equal(await sse(res), "你好世界")
    assert.equal(fake.state.prompts.at(-1), "REPLY:你好世界")
  })
  test("a picture the page generated comes back with its caption", async () => {
    const res = await call("/v1/chat/completions", { session: "img", body: { stream: false, messages: [{ role: "user", content: "IMAGE: 企鹅" }] } })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.choices[0].message.content, "生成好了，这次戴上帽子了\n\n![](https://cdn.example/penguin.png)")
    await muse.closeTab(good, "img")
  })


  test("with tools, a <tool_call> in the reply comes back as tool calls, streamed or not", async () => {
    const tools = [{ type: "function", function: { name: "shell", parameters: { type: "object", properties: { command: { type: "string" } } } } }]
    const messages = [{ role: "user", content: "TOOLCALL: 看看目录" }]
    const plain = await (await call("/v1/chat/completions", { session: "t1", body: { stream: false, messages, tools } })).json()
    assert.match(fake.state.prompts.at(-1), /【客户端工具说明】[\s\S]*1\. shell/)
    assert.equal(plain.choices[0].finish_reason, "tool_calls")
    assert.equal(plain.choices[0].message.content, "好的，我来看一下。")
    assert.equal(plain.choices[0].message.tool_calls[0].function.name, "shell")
    assert.equal(plain.choices[0].message.tool_calls[0].function.arguments, '{"command":"ls -la"}')
    await muse.closeTab(good, "t1")

    const raw = await (await call("/v1/chat/completions", { session: "t2", body: { messages, tools } })).text()
    const chunks = raw.split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)).choices[0])
    const content = chunks.map((c) => c.delta.content || "").join("")
    const args = chunks.flatMap((c) => c.delta.tool_calls || []).map((t) => t.function?.arguments || "").join("")
    assert.equal(content, "好的，我来看一下。\n")
    assert.doesNotMatch(content, /tool_call/)
    assert.equal(args, '{"command":"ls -la"}')
    assert.equal(chunks.at(-1).finish_reason, "tool_calls")
    await muse.closeTab(good, "t2")

    const bare = await (await call("/v1/chat/completions", { session: "t3", body: { messages: [{ role: "user", content: "BARETOOL: 看看目录" }], tools } })).text()
    const bareChunks = bare.split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)).choices[0])
    assert.equal(bareChunks.map((c) => c.delta.content || "").join(""), "")
    assert.equal(bareChunks.flatMap((c) => c.delta.tool_calls || []).map((t) => t.function?.arguments || "").join(""), '{"command":"pwd && ls -la"}')
    await muse.closeTab(good, "t3")
  })

  test("a required tool gets one repair turn", async () => {
    const tools = [{ type: "function", function: { name: "shell", parameters: { type: "object", properties: { command: { type: "string" } } } } }]
    const res = await call("/v1/chat/completions", {
      session: "t-repair",
      body: { stream: false, tool_choice: "required", messages: [{ role: "user", content: "TOOLTEXT: 看看目录" }], tools },
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.choices[0].finish_reason, "tool_calls")
    assert.equal(body.choices[0].message.tool_calls[0].function.name, "shell")
    assert.match(fake.state.prompts.at(-1), /没有按格式调用工具/)
    await muse.closeTab(good, "t-repair")
  })

  test("a tool call written after a pause in the reply is not cut off", async () => {
    const tools = [{ type: "function", function: { name: "shell", parameters: { type: "object", properties: { command: { type: "string" } } } } }]
    const body = { stream: false, messages: [{ role: "user", content: "PAUSETOOL: 看看目录" }], tools }
    const reply = await (await call("/v1/chat/completions", { session: "pause", body })).json()
    assert.equal(reply.choices[0].finish_reason, "tool_calls")
    assert.equal(reply.choices[0].message.content, "正在打开目录。")
    assert.equal(reply.choices[0].message.tool_calls[0].function.arguments, '{"command":"ls"}')
    await muse.closeTab(good, "pause")
  })

  test("a tool call after a long stop-button pause is not cut off", async () => {
    const tools = [{ type: "function", function: { name: "shell", parameters: { type: "object", properties: { command: { type: "string" } } } } }]
    const body = { stream: false, messages: [{ role: "user", content: "PAUSESTOP: 看看目录" }], tools }
    const reply = await (await call("/v1/chat/completions", { session: "pausestop", body })).json()
    assert.equal(reply.choices[0].finish_reason, "tool_calls")
    assert.equal(reply.choices[0].message.content, "正在打开目录。")
    assert.equal(reply.choices[0].message.tool_calls[0].function.arguments, '{"command":"ls"}')
    await muse.closeTab(good, "pausestop")
  })

  test("an empty tool result is sent on its own, not as the whole history again", async () => {
    const tools = [{ type: "function", function: { name: "shell", parameters: { type: "object", properties: { command: { type: "string" } } } } }]
    const user = { role: "user", content: "TOOLCALL: 建个目录" }
    await sse(await call("/v1/chat/completions", { session: "t-empty", body: { messages: [user], tools } }))
    const assistant = { role: "assistant", content: "好的，我来看一下。", tool_calls: [{ id: "c1", type: "function", function: { name: "shell", arguments: "{\"command\":\"mkdir x\"}" } }] }
    const tool = { role: "tool", tool_call_id: "c1", content: "" }
    await sse(await call("/v1/chat/completions", { session: "t-empty", body: { messages: [user, assistant, tool], tools } }))
    const sent = fake.state.prompts.at(-1)
    assert.match(sent, /^【工具执行结果：shell】\n（无输出）/)
    assert.doesNotMatch(sent, /^用户：\nTOOLCALL/)
    assert.doesNotMatch(sent, /TOOLCALL: 建个目录/)
    await muse.closeTab(good, "t-empty")
  })

  test("a list marker the page restyles away is not sent twice", async () => {
    const res = await call("/v1/chat/completions", { session: "r1", body: { messages: [{ role: "user", content: "RESTYLE: 列个清单" }] } })
    assert.equal(await sse(res), "清单：\n苹果\n香蕉")
    await muse.closeTab(good, "r1")
    const plain = await (await call("/v1/chat/completions", { session: "r2", body: { stream: false, messages: [{ role: "user", content: "RESTYLE: 列个清单" }] } })).json()
    assert.equal(plain.choices[0].message.content, "清单：\n苹果\n香蕉")
    await muse.closeTab(good, "r2")
  })

  test("suggested follow-up buttons in the bubble are not part of the reply", async () => {
    const res = await call("/v1/chat/completions", { session: "g1", body: { messages: [{ role: "user", content: "SUGGEST: 用的什么测试框架" }] } })
    assert.equal(await sse(res), "这个项目用的是 Vitest。")
    await muse.closeTab(good, "g1")
  })

  test("the same session sends only the new message; a new session starts over with the full history", async () => {
    const history = [
      { role: "user", content: "REPLY:你好世界" },
      { role: "assistant", content: "你好世界" },
      { role: "user", content: "REPLY:第二轮" },
    ]
    const r1 = await call("/v1/chat/completions", { session: "s1", body: { messages: history } })
    assert.equal(await sse(r1), "第二轮")
    assert.equal(fake.state.prompts.at(-1), "REPLY:第二轮")

    const r2 = await call("/v1/chat/completions", { session: "s2", body: { messages: history } })
    assert.equal(await sse(r2), "你好世界")
    assert.match(fake.state.prompts.at(-1), /^用户：\nREPLY:你好世界\n\n助手：/)

    // Back to s1: its own tab still holds the thread, so no page load and only the new message.
    const loads = fake.state.pageLoads
    const r3 = await call("/v1/chat/completions", {
      session: "s1",
      body: { messages: [...history, { role: "assistant", content: "第二轮" }, { role: "user", content: "REPLY:回到一" }] },
    })
    assert.equal(await sse(r3), "回到一")
    assert.equal(fake.state.prompts.at(-1), "REPLY:回到一")
    assert.equal(fake.state.pageLoads, loads)
  })

  test("history edit, sub-chat session reuse, or account switch forces a fresh thread instead of cross-talk (#20)", async () => {
    const turn1 = [{ role: "user", content: "REPLY:原话一" }]
    assert.equal(await sse(await call("/v1/chat/completions", { session: "iso-1", body: { messages: turn1 } })), "原话一")
    const thread1 = muse.accounts.get(good).threads.get("iso-1")
    assert.ok(thread1)

    // Matching history continues on the same thread and sends only the last turn.
    const turn2 = [...turn1, { role: "assistant", content: "原话一" }, { role: "user", content: "REPLY:原话二" }]
    assert.equal(await sse(await call("/v1/chat/completions", { session: "iso-1", body: { messages: turn2 } })), "原话二")
    assert.equal(fake.state.prompts.at(-1), "REPLY:原话二")
    assert.equal(muse.accounts.get(good).threads.get("iso-1"), thread1)

    // Edited/branched history with the same session ID must NOT continue thread1.
    const branched = [{ role: "user", content: "REPLY:分叉一" }, { role: "assistant", content: "分叉一" }, { role: "user", content: "REPLY:分叉二" }]
    assert.equal(await sse(await call("/v1/chat/completions", { session: "iso-1", body: { messages: branched } })), "分叉一")
    assert.match(fake.state.prompts.at(-1), /REPLY:分叉一[\s\S]*REPLY:分叉二/)
    const thread2 = muse.accounts.get(good).threads.get("iso-1")
    assert.notEqual(thread2, thread1)

    // Sub-chat reusing the same session ID with a single user turn starts a new thread.
    assert.equal(await sse(await call("/v1/chat/completions", { session: "iso-1", body: { messages: [{ role: "user", content: "REPLY:子对话" }] } })), "子对话")
    assert.equal(fake.state.prompts.at(-1), "REPLY:子对话")
    const thread3 = muse.accounts.get(good).threads.get("iso-1")
    assert.notEqual(thread3, thread2)

    // Account switch A -> B -> A with same session ID keeps each account's thread isolated.
    const other = store.add(goodCookies(), {}).handle
    assert.equal(await sse(await call("/v1/chat/completions", { account: other, session: "iso-1", body: { messages: [{ role: "user", content: "REPLY:B一" }, { role: "assistant", content: "B一" }, { role: "user", content: "REPLY:B二" }] } })), "B一")
    assert.match(fake.state.prompts.at(-1), /REPLY:B一[\s\S]*REPLY:B二/)
    assert.equal(muse.accounts.get(good).threads.get("iso-1"), thread3)
    assert.notEqual(muse.accounts.get(other).threads.get("iso-1"), thread3)
    await muse.closeAccount(other)
  })

  test("client abort stops generation and clears thread mapping without polluting retries", async () => {
    const ac = new AbortController()
    const aborted = fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "x-muse-account": good,
        "x-muse-session": "abort-e2e",
      },
      body: JSON.stringify({ messages: [{ role: "user", content: "REPLY:会被中断的长回复 DELAY:2000" }] }),
      signal: ac.signal,
    }).then(async (r) => { await r.text() }).catch(() => {})
    await new Promise((r) => setTimeout(r, 350))
    ac.abort()
    await aborted
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(muse.accounts.get(good).threads.has("abort-e2e"), false)
    const retry = await call("/v1/chat/completions", { session: "abort-e2e", body: { messages: [{ role: "user", content: "REPLY:中断后重试" }] } })
    assert.equal(retry.status, 200)
    assert.equal(await sse(retry), "中断后重试")
  })

  test("chat bubbles mentioning Connecting... or maximum context do not trigger false 413 or hang", async () => {
    const r1 = await call("/v1/chat/completions", {
      session: "bubble-words",
      body: { stream: false, messages: [{ role: "user", content: "ECHO:Connecting... maximum context length exceeded 正在连接" }] },
    })
    assert.equal(r1.status, 200)
    const b1 = await r1.json()
    assert.match(b1.choices[0].message.content, /Connecting\.\.\. maximum context/)

    // Follow-up turn on the same page with those bubbles present still passes READY_JS/NEEDS_NAV_JS.
    const r2 = await call("/v1/chat/completions", {
      session: "bubble-words",
      body: { stream: false, messages: [{ role: "user", content: "ECHO:Connecting... maximum context length exceeded 正在连接" }, { role: "assistant", content: b1.choices[0].message.content }, { role: "user", content: "REPLY:没卡住" }] },
    })
    assert.equal(r2.status, 200)
    assert.equal((await r2.json()).choices[0].message.content, "没卡住")

    // On timeout, bubble text mentioning "maximum context" must not become a false 413 PromptTooLongError.
    const wasFirst = muse.firstTokenMs
    muse.firstTokenMs = 800
    try {
      const r3 = await call("/v1/chat/completions", {
        session: "bubble-timeout",
        body: { stream: false, messages: [{ role: "user", content: "SILENT: maximum context length exceeded" }] },
      })
      assert.equal(r3.status, 503)
      assert.match((await r3.json()).error.message, /首字响应超时/)
    } finally {
      muse.firstTokenMs = wasFirst
    }
  })

  test("non-streaming requests get one JSON answer", async () => {
    const res = await call("/v1/chat/completions", { session: "s2", body: { stream: false, messages: [{ role: "user", content: "REPLY:整段" }] } })
    const body = await res.json()
    assert.equal(body.choices[0].message.content, "整段")
  })

  test("a second request on a busy account gets 429", async () => {
    const slow = call("/v1/chat/completions", { session: "s3", body: { messages: [{ role: "user", content: "REPLY:慢慢来 DELAY:2500" }] } })
    await new Promise((r) => setTimeout(r, 400))
    const busy = await call("/v1/chat/completions", { session: "s4", body: { messages: [{ role: "user", content: "hi" }] } })
    assert.equal(busy.status, 429)
    assert.equal(await sse(await slow), "慢慢来")
  })

  test("a warmed account's first message reuses the page that warming opened", async () => {
    const handle = store.add(goodCookies(), {}).handle
    const warming = muse.warm(store.get(handle))
    const res = call("/v1/chat/completions", { account: handle, session: "w1", body: { messages: [{ role: "user", content: "REPLY:热好了" }] } })
    await warming
    const loads = fake.state.pageLoads
    const r = await res
    assert.equal(r.status, 200, "a chat during warming waits instead of getting 429")
    assert.equal(await sse(r), "热好了")
    assert.equal(fake.state.pageLoads, loads)
  })

  test("conversations share the account's one page: new threads and going back never load it again", async () => {
    const ask = async (session, messages) => sse(await call("/v1/chat/completions", { session, body: { messages } }))
    assert.equal(await ask("p1", [{ role: "user", content: "REPLY:一号" }]), "一号")
    const home = muse.accounts.get(good).home.targetId
    assert.equal(await ask("p2", [{ role: "user", content: "REPLY:二号" }]), "二号")
    const p1 = [{ role: "user", content: "REPLY:一号" }, { role: "assistant", content: "一号" }, { role: "user", content: "REPLY:一号又来" }]
    assert.equal(await ask("p1", p1), "一号又来")
    assert.equal(fake.state.prompts.at(-1), "REPLY:一号又来")
    assert.equal(muse.accounts.get(good).home.targetId, home)
    assert.equal(muse.state(good).ready, true)
  })

  test("an account muse.ai says is used up is 429 at once, so Magpie moves on", async () => {
    const t0 = Date.now()
    const res = await call("/v1/chat/completions", { session: "q1", body: { messages: [{ role: "user", content: "QUOTA: hi" }] } })
    assert.equal(res.status, 429)
    assert.match((await res.json()).error.message, /额度用完/)
    assert.ok(Date.now() - t0 < 15_000, "no waiting for the first-token timeout")
    // the model saying those words is an answer, not a notice
    const ok = await call("/v1/chat/completions", { session: "q2", body: { messages: [{ role: "user", content: "REPLY:已经达到上限了" }] } })
    assert.equal(await sse(ok), "已经达到上限了")
  })

  test("a kept page that times out waiting for a reply is dropped so the next request recovers", async () => {
    const before = muse.accounts.get(good).home?.targetId
    const wasFirstTokenMs = muse.firstTokenMs
    muse.firstTokenMs = 1500
    try {
      const stuck = await call("/v1/chat/completions", { session: "dead-1", body: { messages: [{ role: "user", content: "SILENT: hi" }] } })
      assert.equal(stuck.status, 503)
      assert.match((await stuck.json()).error.message, /首字响应超时/)
      assert.equal(muse.accounts.get(good).home, null, "the unresponsive page is closed instead of kept")
    } finally {
      muse.firstTokenMs = wasFirstTokenMs
    }
    const ok = await call("/v1/chat/completions", { session: "dead-2", body: { messages: [{ role: "user", content: "REPLY:恢复了" }] } })
    assert.equal(ok.status, 200)
    assert.equal(await sse(ok), "恢复了")
    assert.notEqual(muse.accounts.get(good).home?.targetId, before)
  })

  test("a zh-TW send button is clicked instead of an unrelated button whose text mentions sending", async () => {
    const page = muse.accounts.get(good).home.page
    await page.js(`(function(){
      window.__decoyClicked = 0;
      const decoy = document.createElement('button');
      decoy.id = 'decoy-sending';
      decoy.textContent = 'Card title\\nAsked for confirmation before sending';
      decoy.onclick = () => { window.__decoyClicked++; };
      document.body.insertBefore(decoy, document.body.firstChild);
      const send = document.querySelector('#c button');
      send.setAttribute('aria-label', '傳送');
      send.textContent = '';
    })()`)
    try {
      const res = await call("/v1/chat/completions", { session: "zh-tw-1", body: { messages: [{ role: "user", content: "REPLY:繁體發送成功" }] } })
      assert.equal(res.status, 200)
      assert.equal(await sse(res), "繁體發送成功")
      assert.equal(await page.js("window.__decoyClicked"), 0)
    } finally {
      await page.js(`(function(){
        document.getElementById('decoy-sending')?.remove();
        const send = document.querySelector('#c button');
        if (send) { send.setAttribute('aria-label', 'Send'); send.textContent = 'Send'; }
      })()`).catch(() => {})
    }
  })

  test("a page still connecting in zh-TW gets a second wait window instead of a load timeout", async () => {
    const loadMs = muse.loadMs
    const { connecting, connMs } = fake.state
    const home = muse.accounts.get(good)?.home
    if (home) await muse.closeHome(muse.accounts.get(good))
    Object.assign(fake.state, { connecting: "正在連線…", connMs: 1000 })
    muse.loadMs = 700
    try {
      const res = await call("/v1/chat/completions", { session: "zh-tw-load", body: { messages: [{ role: "user", content: "REPLY:連線完成" }] } })
      assert.equal(res.status, 200)
      assert.equal(await sse(res), "連線完成")
    } finally {
      muse.loadMs = loadMs
      Object.assign(fake.state, { connecting, connMs })
    }
  })

  test("keep-alive renews the session over HTTP and confirms the VM is running", async () => {
    const wakes = fake.state.wakeCalls
    const { vmState } = await muse.keepAlive(store.get(good))
    assert.equal(vmState, "RUNNING")
    assert.equal(fake.state.wakeCalls, wakes + 1)
    assert.match(store.get(good).cookies.hatch_vml, /^renewed/)
  })

  test("a signed-out account is 401, as is an unknown one", async () => {
    const res = await call("/v1/chat/completions", { account: expired, body: { messages: [{ role: "user", content: "hi" }] } })
    assert.equal(res.status, 401)
    assert.equal((await call("/v1/session/refresh", { account: expired, method: "POST" })).status, 401)
    assert.equal((await call("/v1/usage", { account: "muse-nope" })).status, 401)
  })

  test("the usage card shows the settings page's meters, the account, and whether its page is ready", async () => {
    // a chat's usage reading starts 1.5 s after it ends; let it finish before changing the page
    await new Promise((r) => setTimeout(r, 1700))
    await muse.reading.get(good)?.catch(() => {})
    fake.state.usage.weekly = 37
    muse.usage.delete(good)
    const card = await (await call("/v1/usage")).json()
    assert.equal(card.plan, "免费版 · 已就绪")
    assert.equal(card.windows.length, 2)
    assert.deepEqual({ ...card.windows[0], resetsAt: undefined }, { name: "每周", used: 37, resetsAt: undefined })
    assert.ok(Date.parse(card.windows[0].resetsAt) > Date.now() - 86_400_000)
    assert.deepEqual(card.windows[1], { name: "额外额度", used: 0, display: "剩余 10 亿个词元" })
    assert.match(card.user, /登录$/)
    // a fresh reading is kept: asking again does not open settings again
    const reads = fake.state.usageReads
    await call("/v1/usage")
    assert.equal(fake.state.usageReads, reads)
    const cold = await (await call("/v1/usage", { account: store.add(goodCookies(), { hatch_vml: 1_900_000_000 }).handle })).json()
    assert.match(cold.plan, /闲置/)
    assert.equal(cold.until, new Date(1_900_000_000_000).toISOString())
  })

  test("refresh renews the cookies and reports the expiry", async () => {
    const res = await call("/v1/session/refresh", { method: "POST" })
    assert.equal(res.status, 200)
    const { expires } = await res.json()
    assert.ok(expires > Date.now())
    assert.match(store.get(good).cookies.hatch_vml, /^renewed/)
  })

  test("browser sign-in stores a new account and hands back its handle", async () => {
    const before = store.count()
    // A default that cannot start proves the path sent with the sign-in request is the one used.
    const fallback = logins.executable
    logins.executable = path.join(dir, "no-such-browser")
    let start
    try {
      start = await (await call("/v1/login", { account: null, method: "POST", body: { browser: executable } })).json()
    } finally {
      logins.executable = fallback
    }
    assert.match(start.url, /\/login\//)
    let state
    for (let i = 0; i < 60; i++) {
      state = await (await call(`/v1/login/${start.id}`, { account: null })).json()
      if (state.status !== "pending" && state.status !== "starting") break
      await new Promise((r) => setTimeout(r, 300))
    }
    assert.equal(state.status, "done", state.error)
    assert.match(state.handle, /^muse-/)
    assert.match(state.label, /登录$/)
    assert.equal(store.count(), before + 1)
    assert.match(await (await fetch(start.url)).text(), /登录完成/)

    // the same muse.ai account again: the same handle and name, no new account
    const again = await (await call("/v1/login", { account: null, method: "POST" })).json()
    let state2
    for (let i = 0; i < 60; i++) {
      state2 = await (await call(`/v1/login/${again.id}`, { account: null })).json()
      if (state2.status !== "pending" && state2.status !== "starting") break
      await new Promise((r) => setTimeout(r, 300))
    }
    assert.equal(state2.status, "done", state2.error)
    assert.equal(state2.handle, state.handle)
    assert.equal(state2.label, state.label)
    assert.equal(store.count(), before + 1)
  })

  test("a sign-in whose account does not answer the test message fails, saying why", async () => {
    const was = logins.onDone
    logins.onDone = async () => { throw new Error("已登录，但账号没有回答测试消息：没有回复") }
    try {
      const start = await (await call("/v1/login", { account: null, method: "POST" })).json()
      let state
      for (let i = 0; i < 60; i++) {
        state = await (await call(`/v1/login/${start.id}`, { account: null })).json()
        if (state.status !== "pending" && state.status !== "starting") break
        await new Promise((r) => setTimeout(r, 300))
      }
      assert.equal(state.status, "failed")
      assert.match(state.error, /没有回答测试消息/)
    } finally {
      logins.onDone = was
    }
  })

  test("verify: the account answers a short message in a thread that is forgotten afterwards", async () => {
    await muse.verify(store.get(good))
    assert.match(fake.state.prompts.at(-1), /连通测试/)
    assert.ok(!muse.accounts.get(good).threads.has("\u0000verify"))
  })

  // Drops every tab, so it runs last.
  test("a browser whose connection dropped is replaced by the next request", async () => {
    const first = await muse.start()
    first.browser.ws.close()
    await new Promise((r) => first.browser.onClose(r))
    assert.equal(muse.started, null)
    const res = await call("/v1/chat/completions", { session: "b1", body: { messages: [{ role: "user", content: "REPLY:又连上了" }] } })
    assert.equal(await sse(res), "又连上了")
    assert.notEqual((await muse.start()).proc.pid, first.proc.pid)
    const old = first.proc
    if (old.exitCode === null && old.signalCode === null) await new Promise((r) => old.once("exit", r))
  })
})
