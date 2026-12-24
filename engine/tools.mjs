// Tool calling over a web chat that has none. The request's tools are described in the prompt and
// the model asks for one in a tool_call code block, which is parsed back into OpenAI tool_calls.
// muse.ai's assistant runs commands in its own cloud VM, so the prompt has to say plainly that the
// user's machine is not that VM; told only "you may call these tools", it answers from its own.
// The reply is read as rendered: outside a code block markdown eats backslashes, asterisks and
// anything shaped like an HTML tag, so a call written there arrives broken.

const ARGS_IN_HISTORY = 1500
const SLIM_TOOL_THRESHOLD = 20
const TOOL_DESC_CAP = 160
const PARAM_DESC_CAP = 80

function slimDesc(text, max) {
  const compact = String(text || "").replace(/\s+/g, " ").trim()
  if (!max || compact.length <= max) return compact
  return compact.slice(0, max - 1).trimEnd() + "…"
}

const normToolName = (s) => s.replace(/[_-]/g, "").toLowerCase()

function resolveToolName(rawName, names) {
  if (typeof rawName !== "string" || !rawName) return ""
  if (names.has(rawName)) return rawName
  const target = normToolName(rawName)
  if (!target) return ""
  const matches = []
  for (const n of names) {
    if (normToolName(n) === target) matches.push(n)
  }
  return matches.length === 1 ? matches[0] : ""
}

// [{name, description, parameters}] from Chat Completions tools ({type:"function", function})
// and Responses-style ones ({type:"function", name, parameters}). Other kinds are left out.
export function functions(tools) {
  if (!Array.isArray(tools)) return []
  return tools
    .filter((t) => t && typeof t === "object" && (t.type === undefined || t.type === "function"))
    .map((t) => (t.function && typeof t.function === "object" ? t.function : t))
    .filter((f) => f && typeof f.name === "string" && f.name && (f.type === undefined || f.type === "function"))
    .map((f) => ({ name: f.name, description: String(f.description || "").trim(), parameters: f.parameters }))
}

// The function tool_choice names, "none", "required", or "" (the model decides).
function choice(toolChoice) {
  if (toolChoice === "none" || toolChoice === "required") return toolChoice
  if (toolChoice && typeof toolChoice === "object") return toolChoice.function?.name || toolChoice.name || ""
  return ""
}

function typeOf(spec, seen = new WeakSet()) {
  if (!spec || typeof spec !== "object") return "any"
  if (seen.has(spec)) return "recursive"
  seen.add(spec)
  try {
    if (Array.isArray(spec.enum)) return spec.enum.map((v) => JSON.stringify(v)).join(" | ")
    if (spec.type === "array") return `array<${typeOf(spec.items, seen)}>`
    if (spec.type) return Array.isArray(spec.type) ? spec.type.join(" | ") : spec.type
    for (const key of ["anyOf", "oneOf", "allOf"]) {
      if (Array.isArray(spec[key]) && spec[key].length) {
        const sep = key === "allOf" ? " & " : " | "
        return spec[key].map((s) => typeOf(s, seen)).join(sep)
      }
    }
    return spec.properties ? "object" : "any"
  } finally {
    seen.delete(spec)
  }
}

function params(schema, indent = "   ", seen = new WeakSet(), descMax = 0) {
  if (!schema || typeof schema !== "object") return `${indent}（无参数）`
  if (seen.has(schema)) return `${indent}（循环引用）`
  seen.add(schema)
  try {
    const props = schema.properties
    if (!props || !Object.keys(props).length) {
      const unionKey = ["oneOf", "anyOf", "allOf"].find((k) => Array.isArray(schema[k]) && schema[k].length)
      if (unionKey) {
        const label = unionKey === "allOf" ? "全部满足" : "任选其一"
        const parts = schema[unionKey]
          .filter((s) => s && typeof s === "object")
          .map((s) => s.properties && Object.keys(s.properties).length
            ? params(s, indent + "  ", seen, descMax)
            : `${indent}  - (${typeOf(s, seen)})`)
        if (parts.length) return `${indent}（${label}）\n${parts.join("\n")}`
      }
      return `${indent}（无参数）`
    }
    const required = new Set(Array.isArray(schema.required) ? schema.required : [])
    return Object.entries(props).map(([name, spec]) => {
      const rawDesc = spec && typeof spec === "object" && spec.description ? String(spec.description).trim() : ""
      const desc = rawDesc ? ` ${descMax ? slimDesc(rawDesc, descMax) : rawDesc}` : ""
      const line = `${indent}- ${name} (${typeOf(spec, seen)}, ${required.has(name) ? "必填" : "可选"})${desc}`
      const inner = spec && typeof spec === "object"
        ? (spec.type === "object" || (!spec.type && spec.properties)
          ? spec
          : spec.type === "array" && spec.items && typeof spec.items === "object" && (spec.items.type === "object" || spec.items.properties)
            ? spec.items
            : null)
        : null
      if (!inner?.properties) return line
      return seen.has(inner) ? `${line}\n${indent}  （循环引用）` : `${line}\n${params(inner, indent + "  ", seen, descMax)}`
    }).join("\n")
  } finally {
    seen.delete(schema)
  }
}

// "required", a specific tool name, or "" when the model may answer with text.
export function toolChoiceRequired(tools, toolChoice) {
  const list = functions(tools)
  if (!list.length) return ""
  const pick = choice(toolChoice)
  if (pick === "required") return "required"
  if (pick && list.some((f) => f.name === pick)) return pick
  return ""
}

// The required function name when tool_choice specifies a particular available tool, or "".
export function toolChoiceName(tools, toolChoice) {
  const req = toolChoiceRequired(tools, toolChoice)
  return req === "required" ? "" : req
}

// The protocol appended to a whole conversation; "" when there are no tools or tool_choice is "none".
export function toolsPrompt(tools, toolChoice) {
  const list = functions(tools)
  const pick = choice(toolChoice)
  if (!list.length || pick === "none") return ""
  const lines = [
    "【客户端工具说明】",
    "这段对话来自用户本机的一个客户端。用户的文件、项目和命令行都在他自己的电脑上，不在你的工作环境里；你自己的沙箱、虚拟机和内置工具碰不到用户的电脑，所以不要用它们来查看或修改用户的文件、运行用户的命令。",
    "客户端可以替你在用户电脑上执行下面这些工具。需要时输出一个 tool_call 代码块，块里只有一个 JSON 对象，客户端执行后会把结果发回给你：",
    "```tool_call",
    '{"name": "工具名", "arguments": {参数}}',
    "```",
    "一次需要多个就输出多个代码块。工具调用一定要放在代码块里，参数必须是合法 JSON，按下面每个工具的参数说明填写。不需要工具时直接用自然语言回答。",
    "不要让用户自己去运行命令、复制粘贴结果：需要用户电脑上的什么信息或操作，就直接调用工具。",
  ]
  if (pick === "required") lines.push("这一轮必须至少调用一个工具。")
  else if (pick) lines.push(`这一轮必须调用工具 ${pick}。`)
  lines.push("", "可用工具：")
  const slim = list.length > SLIM_TOOL_THRESHOLD
  list.forEach((f, i) => {
    const desc = slim ? slimDesc(f.description, TOOL_DESC_CAP) : f.description
    lines.push(`${i + 1}. ${f.name}${desc ? ` — ${desc}` : ""}`, "   参数：", params(f.parameters, "   ", new WeakSet(), slim ? PARAM_DESC_CAP : 0))
  })
  return lines.join("\n")
}

// Appended to a message sent into a conversation that already holds the protocol.
export const TOOLS_REMINDER = "（用户电脑上的操作仍然用 tool_call 代码块请求客户端执行。）"

// An assistant turn's tool calls as the code blocks the model is asked to write.
export function callsAsText(toolCalls) {
  return toolCalls.map((c) => {
    const name = c?.function?.name || c?.name || ""
    let args = c?.function?.arguments ?? c?.arguments ?? "{}"
    if (typeof args !== "string") args = JSON.stringify(args)
    else if (!args.trim()) args = "{}"
    if (args.length > ARGS_IN_HISTORY) {
      args = JSON.stringify({ _truncated: true, preview: args.slice(0, ARGS_IN_HISTORY) })
    }
    return "```tool_call\n" + `{"name": ${JSON.stringify(name)}, "arguments": ${args}}` + "\n```"
  }).join("\n")
}

const TAG = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g
// A code block the page rendered without its fences keeps the language label on its own line.
const LABEL = /^[ \t]*tool_call[ \t]*\r?\n(?:[ \t]*(?:复制|复制代码|Copy|Copy code)[ \t]*\r?\n)?[ \t]*/gm
const CODE_SPAN = /(````[\s\S]*?````|```[\s\S]*?```|`[^`\r\n]+`)/g
const MUSE_ARTIFACT = /\[\[hatch_widget:(?:(?!\[\[)[\s\S])*?\]\]|<message_break\s*(?:\/>|>\s*<\/message_break>)/gi

// String-aware balanced JSON scanner for {...} and [...].
// Returns { value, end } where end is right after the closing delimiter, or null.
export function scanJsonValue(str, start = 0) {
  if (typeof str !== "string") return null
  let i = Math.max(0, start)
  while (i < str.length && /\s/.test(str[i])) i++
  const open = str[i]
  if (open !== "{" && open !== "[") return null
  const stack = [open === "{" ? "}" : "]"]
  let inString = false
  let escape = false
  for (let j = i + 1; j < str.length; j++) {
    const ch = str[j]
    if (inString) {
      if (escape) escape = false
      else if (ch === "\\") escape = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === "{") stack.push("}")
    else if (ch === "[") stack.push("]")
    else if (ch === "}" || ch === "]") {
      if (stack.pop() !== ch) return null
      if (stack.length === 0) {
        try {
          return { value: JSON.parse(str.slice(i, j + 1)), end: j + 1 }
        } catch {
          return null
        }
      }
    }
  }
  return null
}

function extractFences(text) {
  const fences = []
  let i = 0
  while (i < text.length) {
    const openAt = text.indexOf("```", i)
    if (openAt === -1) break
    const lineStart = text.lastIndexOf("\n", openAt - 1) + 1
    const atLineStart = /^[ \t]*$/.test(text.slice(lineStart, openAt))
    const afterTicks = openAt + 3
    const lineOpen = atLineStart && text.slice(afterTicks).match(/^([A-Za-z_]*)[ \t]*\r?\n/)
    if (lineOpen) {
      const lang = lineOpen[1]
      const bodyStart = afterTicks + lineOpen[0].length
      // Prefer balanced JSON scanning so nested triple backticks inside JSON strings never truncate.
      const scanned = scanJsonValue(text, bodyStart)
      if (scanned) {
        const tailMatch = text.slice(scanned.end).match(/^[ \t\r\n]*```[ \t]*(?=\r?\n|$)/)
        if (tailMatch) {
          const end = scanned.end + tailMatch[0].length
          fences.push({ lang, body: text.slice(bodyStart, scanned.end), raw: text.slice(lineStart, end), start: lineStart, end, value: scanned.value })
          i = end
          continue
        }
      }
      const closeSearchFrom = Math.max(0, bodyStart - 1)
      const closeMatch = text.slice(closeSearchFrom).match(/\r?\n[ \t]*```[ \t]*(?=\r?\n|$)/)
      if (!closeMatch) {
        i = afterTicks
        continue
      }
      const closeStart = closeSearchFrom + closeMatch.index
      const end = closeStart + closeMatch[0].length
      fences.push({ lang, body: text.slice(bodyStart, Math.max(bodyStart, closeStart)), raw: text.slice(lineStart, end), start: lineStart, end })
      i = end
      continue
    }
    // Single-line / inline fence, e.g. ```tool_call {"name":"x","arguments":{}}```
    const inlineOpen = text.slice(afterTicks).match(/^([A-Za-z_]*)[ \t]*/)
    const lang = inlineOpen ? inlineOpen[1] : ""
    const bodyStart = afterTicks + (inlineOpen ? inlineOpen[0].length : 0)
    const scanned = scanJsonValue(text, bodyStart)
    if (scanned) {
      const tailMatch = text.slice(scanned.end).match(/^[ \t]*```/)
      if (tailMatch) {
        const end = scanned.end + tailMatch[0].length
        fences.push({ lang, body: text.slice(bodyStart, scanned.end), raw: text.slice(openAt, end), start: openAt, end, value: scanned.value })
        i = end
        continue
      }
    }
    const closeAt = text.indexOf("```", bodyStart)
    if (closeAt === -1) break
    const end = closeAt + 3
    fences.push({ lang, body: text.slice(bodyStart, closeAt), raw: text.slice(openAt, end), start: openAt, end })
    i = end
  }
  return fences
}

function removeRanges(text, ranges) {
  if (!ranges.length) return text
  const sorted = [...ranges].sort((a, b) => a[0] - b[0])
  let out = ""
  let pos = 0
  for (const [start, end] of sorted) {
    if (start < pos) continue
    out += text.slice(pos, start)
    pos = end
  }
  return out + text.slice(pos)
}

function asCall(obj, names, requireArgs = false) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null
  const fn = obj.function && typeof obj.function === "object" ? obj.function : null
  const rawName = obj.name || obj.tool || fn?.name
  const name = resolveToolName(rawName, names)
  if (!name) return null
  // Loose shapes (bare JSON) need an argument field: {"name": "shell", "version": 2} is not a call.
  if (requireArgs && !("arguments" in obj || "parameters" in obj || "args" in obj || (fn && "arguments" in fn))) return null
  let args = obj.arguments ?? obj.parameters ?? obj.args ?? fn?.arguments ?? {}
  if (typeof args === "string") {
    try {
      args = JSON.parse(args)
    } catch {
      return null
    }
  }
  return { name, arguments: JSON.stringify(args) }
}

function parseJSON(raw) {
  const body = raw.trim().replace(/^```(?:tool_call|json|JSON)?\s*/, "").replace(/\s*```$/, "")
  try {
    return JSON.parse(body)
  } catch {
    return undefined
  }
}

// {calls: [{name, arguments}], content} from a reply. Only names among the request's tools count.
// A reply that quotes a tool-shaped JSON while explaining something is text, not a call: tags and
// ```tool_call fences are explicit, while ```json and bare JSON count only when the whole reply is
// that block (or a rendered tool_call label stands right before it).
export function parseToolCalls(text, tools) {
  const names = new Set(functions(tools).map((f) => f.name))
  const calls = []
  let content = text
  for (const m of text.matchAll(TAG)) {
    const parsed = parseJSON(m[1])
    for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
      const call = asCall(item, names)
      if (call) calls.push(call)
    }
  }
  if (calls.length) content = text.replace(TAG, "")
  else {
    const removed = []
    for (const fence of extractFences(text)) {
      const lang = fence.lang.toLowerCase()
      // Compatibility shapes are accepted only when the block is the whole reply: a JSON block
      // inside prose is often a quotation, and executing it would run what the model only showed.
      const whole = text.trim() === fence.raw.trim()
      if (lang !== "tool_call" && !(whole && (lang === "json" || lang === ""))) continue
      const parsed = fence.value !== undefined ? fence.value : parseJSON(fence.body)
      const found = (Array.isArray(parsed) ? parsed : [parsed]).map((item) => asCall(item, names))
      if (found.length && found.every(Boolean)) {
        calls.push(...found)
        removed.push([fence.start, fence.end])
      }
    }
    if (removed.length) content = removeRanges(text, removed)
  }
  if (!calls.length) {
    const value = parseJSON(text)
    const whole = value === undefined ? null : (Array.isArray(value) ? value : [value]).map((item) => asCall(item, names, true))
    if (whole?.length && whole.every(Boolean)) {
      calls.push(...whole)
      content = ""
    } else {
      // The page dropped the fences of a rendered tool_call block but kept its label.
      const removed = []
      LABEL.lastIndex = 0
      let m
      while ((m = LABEL.exec(text)) !== null) {
        const jsonStart = m.index + m[0].length
        const scanned = scanJsonValue(text, jsonStart)
        if (!scanned) {
          // Do not advance past subsequent valid tool_call blocks on malformed JSON.
          LABEL.lastIndex = jsonStart
          continue
        }
        const found = (Array.isArray(scanned.value) ? scanned.value : [scanned.value]).map((item) => asCall(item, names, true))
        if (!found.length || !found.every(Boolean)) {
          LABEL.lastIndex = scanned.end
          continue
        }
        calls.push(...found)
        removed.push([m.index, scanned.end])
        LABEL.lastIndex = scanned.end
      }
      if (removed.length) content = removeRanges(text, removed)
    }
  }
  if (calls.length) content = stripLabels(content, true)
  return { calls, content: content.replace(/(?:\r?\n){3,}/g, "\n\n").trim() }
}

// A rendered code block leaves its language label and copy button behind as lines of their own.
// When copyOnly is true, strip only UI copy labels while keeping tool_call/json labels intact.
export function stripLabels(text, copyOnly = false) {
  const pattern = copyOnly
    ? /^[ \t]*(?:复制|复制代码|Copy|Copy code)[ \t]*(?:\r?\n|$)/gm
    : /^[ \t]*(?:tool_call|json|JSON|复制|复制代码|Copy|Copy code)[ \t]*(?:\r?\n|$)/gm
  return String(text || "").replace(pattern, "")
}

// Remove upstream Muse UI artifacts like [[hatch_widget:...]] and <message_break/> outside code blocks.
export function stripMuseArtifacts(text) {
  const input = String(text || "")
  if (!input.includes("[[hatch_widget:") && !/<message_break/i.test(input)) return input
  return input.split(CODE_SPAN).map((part, i) => (i % 2 === 1 ? part : part.replace(MUSE_ARTIFACT, ""))).join("")
}
