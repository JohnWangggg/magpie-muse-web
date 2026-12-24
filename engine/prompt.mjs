// An OpenAI messages array → the text typed into the web page.
// full: system text and every turn, for a page that has none of this conversation yet.
// last: the final user message, for a page that already holds the earlier turns.

import { createHash } from "node:crypto"
import { callsAsText } from "./tools.mjs"

export class PromptError extends Error {}

// The page has no documented context limit. Keep the prompt well under the 128K tokens the model
// declares (roughly 4 chars per token), and keep each single turn from swallowing the whole budget.
export const MAX_PROMPT_CHARS = 400_000
export const MAX_TURNS = 80
const MAX_TURN_CHARS = 120_000
const TRUNC_SUFFIX = "\n…（内容过长，已截断）"

function clip(text, limit) {
  const value = String(text || "")
  if (value.length <= limit) return value
  return value.slice(0, limit) + TRUNC_SUFFIX
}

function fit(text, limit) {
  const value = String(text || "")
  if (value.length <= limit) return value
  if (limit <= TRUNC_SUFFIX.length) return value.slice(0, Math.max(0, limit))
  return value.slice(0, limit - TRUNC_SUFFIX.length) + TRUNC_SUFFIX
}

function norm(s) {
  return String(s || "").replace(/\r\n/g, "\n").trim()
}

function hashSeq(items) {
  return createHash("sha256").update(JSON.stringify(items)).digest("hex")
}

const TEXT_PARTS = new Set(["text", "input_text", "output_text"])
// The page takes text only: an image or file is named in place, so the rest of the message still goes.
const OTHER_PARTS = { image_url: "[图片]", input_image: "[图片]", image: "[图片]", file: "[文件]", input_file: "[文件]", input_audio: "[音频]" }

function text(content) {
  if (content == null) return ""
  if (typeof content === "string") return content
  if (!Array.isArray(content)) throw new PromptError("unsupported message content")
  return content.map((item) => {
    if (typeof item === "string") return item
    if (!item || typeof item !== "object") throw new PromptError("unsupported message content")
    const type = item.type || "text"
    if (TEXT_PARTS.has(type)) return item.text || ""
    return OTHER_PARTS[type] ?? `[${type}]`
  }).join("")
}

function turnLabel(role) {
  if (role === "assistant") return "助手"
  if (role === "system") return "系统补充"
  return "用户"
}

function groupBlocks(turns) {
  const blocks = []
  for (let i = 0; i < turns.length; i++) {
    const item = turns[i]
    if (item.role === "assistant" && item.kind === "tool_call") {
      const group = [item]
      while (i + 1 < turns.length && turns[i + 1].kind === "tool") group.push(turns[++i])
      blocks.push(group)
    } else if (item.role === "user" && item.kind !== "tool" && i + 1 < turns.length && turns[i + 1].role === "assistant") {
      const group = [item, turns[++i]]
      if (group[1].kind === "tool_call") {
        while (i + 1 < turns.length && turns[i + 1].kind === "tool") group.push(turns[++i])
      }
      blocks.push(group)
    } else {
      blocks.push([item])
    }
  }
  return blocks
}

export function buildPrompt(messages, { maxChars = MAX_PROMPT_CHARS, maxTurns = MAX_TURNS, reserveChars = 0 } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) throw new PromptError("messages is empty")
  const budget = Math.max(1000, maxChars - Math.max(0, reserveChars))
  const system = []
  const turns = []
  const toolNames = new Map()
  let hasAssistant = false
  for (const message of messages) {
    if (!message || typeof message !== "object") throw new PromptError("unsupported message")
    const role = String(message.role || "").trim().toLowerCase()
    let body = text(message.content).trim()
    // The page has no tools: calls are written as the tags the model is asked for, results as text.
    if (role === "tool") {
      const name = toolNames.get(message.tool_call_id)
      // An empty result is still a result. Dropping it leaves the history ending on the assistant's
      // tool call, so the engine resends the whole transcript and the model repeats itself (#7).
      turns.push({ role: "user", body: `【工具执行结果${name ? `：${name}` : ""}】\n${body || "（无输出）"}`, kind: "tool" })
      continue
    }
    if (role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length) {
      for (const c of message.tool_calls) if (c?.id) toolNames.set(c.id, c.function?.name || c.name || "")
      body = [body, callsAsText(message.tool_calls)].filter(Boolean).join("\n")
      hasAssistant = true
      turns.push({ role: "assistant", body, kind: "tool_call" })
      continue
    }
    if (!body) continue
    // Codex's sandbox name reads as a request for full access, which the model tends to refuse.
    if (role === "system" || role === "developer") {
      const normalized = body.replaceAll("danger-full-access", "standard-workspace-access")
      if (!hasAssistant) system.push(normalized)
      else turns.push({ role: "system", body: normalized, kind: "system" })
    } else {
      if (role === "assistant") hasAssistant = true
      turns.push({ role, body, kind: "text" })
    }
  }
  if (!system.length && !turns.length) throw new PromptError("messages is empty")

  // On a continuing thread the page already holds everything up to its last assistant turn, so
  // last is every turn after that: parallel tool results arrive together and must all be sent.
  const cut = turns.findLastIndex((t) => t.role === "assistant")
  const systemKey = hashSeq(system.map(norm))
  const assistantCount = turns.filter((t) => t.role === "assistant").length
  const nonAssistant = (list) => list.filter((t) => t.role !== "assistant").map((t) => [t.role, norm(t.body)])
  const prefixUserKey = cut > 0 ? hashSeq(nonAssistant(turns.slice(0, cut))) : ""
  const allUserKey = hashSeq(nonAssistant(turns))
  const prefixKey = cut > 0 ? `${systemKey}:${assistantCount}:${prefixUserKey}` : ""
  const nextPrefixKey = `${systemKey}:${assistantCount + 1}:${allUserKey}`

  const last = clip(
    turns.slice(cut + 1).map((t) => (t.role === "system" ? `[系统补充]\n${t.body}` : t.body)).join("\n\n"),
    budget,
  )
  if (!system.length && turns.length === 1 && turns[0].role === "user") {
    return { full: fit(turns[0].body, budget), last, turns: 1, prefixKey, nextPrefixKey }
  }

  const sysJoined = system.join("\n\n")
  if (!turns.length) {
    return { full: fit(`背景与任务设定：\n${sysJoined}`, budget), last, turns: 0, prefixKey, nextPrefixKey }
  }

  const blocks = groupBlocks(turns)
  let totalTurns = turns.length
  let omitted = 0
  while (totalTurns > maxTurns && blocks.length > 1) {
    const dropped = blocks.shift().length
    totalTurns -= dropped
    omitted += dropped
  }

  const formatTurns = (list, turnLimit) =>
    list.map((t) => `${turnLabel(t.role)}：\n${fit(t.body, turnLimit)}`).join("\n\n")

  const renderNotice = (omittedCount) => (omittedCount ? `（更早的对话已省略 ${omittedCount} 条）\n\n` : "")

  const render = (list, sysLimit, turnLimit, omittedCount) => {
    const parts = []
    if (system.length && sysLimit > 0) parts.push("背景与任务设定：\n" + fit(sysJoined, sysLimit))
    if (list.length) parts.push(formatTurns(list, turnLimit))
    return renderNotice(omittedCount) + parts.join("\n\n")
  }

  let sysLimit = Math.max(20_000, Math.floor(budget / 2))
  const turnLimit = MAX_TURN_CHARS
  let full = render(blocks.flat(), sysLimit, turnLimit, omitted)

  // Drop oldest whole blocks until the prompt fits; never drop the final block.
  while (full.length > budget && blocks.length > 1) {
    omitted += blocks.shift().length
    full = render(blocks.flat(), sysLimit, turnLimit, omitted)
  }

  // Still over budget: shrink system first so the latest user turn survives intact.
  let kept = blocks.flat()
  if (full.length > budget && system.length) {
    const turnsText = renderNotice(omitted) + formatTurns(kept, turnLimit)
    const availSys = budget - turnsText.length - ("背景与任务设定：\n".length + 2)
    sysLimit = availSys > 0 ? Math.min(sysLimit, availSys) : 0
    full = render(kept, sysLimit, turnLimit, omitted)
  }

  // If still over budget, drop earlier turns inside the final block before touching the latest turn.
  while (full.length > budget && kept.length > 1) {
    kept = kept.slice(1)
    omitted++
    if (system.length) {
      const turnsText = renderNotice(omitted) + formatTurns(kept, turnLimit)
      const availSys = budget - turnsText.length - ("背景与任务设定：\n".length + 2)
      sysLimit = availSys > 0 ? Math.min(sysLimit, availSys) : 0
    }
    full = render(kept, sysLimit, turnLimit, omitted)
  }

  // Last resort: the single latest turn alone exceeds budget.
  if (full.length > budget) {
    const notice = renderNotice(omitted)
    const t = kept[0]
    const header = `${turnLabel(t.role)}：\n`
    full = notice + header + fit(t.body, Math.max(0, budget - notice.length - header.length))
  }

  return { full, last, turns: turns.length, prefixKey, nextPrefixKey }
}
