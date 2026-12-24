import { describe, test } from "node:test"
import assert from "node:assert/strict"
import {
  callsAsText,
  functions,
  parseToolCalls,
  scanJsonValue,
  stripLabels,
  stripMuseArtifacts,
  toolChoiceName,
  toolChoiceRequired,
  toolsPrompt,
} from "../engine/tools.mjs"
import { buildPrompt } from "../engine/prompt.mjs"

const TOOLS = [
  { type: "function", function: { name: "write_file", parameters: { type: "object" } } },
  { type: "function", function: { name: "shell", parameters: { type: "object" } } },
  { type: "function", function: { name: "read", parameters: { type: "object" } } },
]

describe("scanJsonValue", () => {
  test("handles nested objects, arrays, escaped quotes, backslashes, and trailing prose", () => {
    const s = '  {"a": "```js\\nconst x = \\"}\\"\\n```", "b": [1, {"c": "\\\\"}]} trailing text'
    const res = scanJsonValue(s, 0)
    assert.ok(res)
    assert.deepEqual(res.value, { a: '```js\nconst x = "}"\n```', b: [1, { c: "\\" }] })
    assert.equal(s.slice(res.end), " trailing text")
    assert.equal(scanJsonValue("{broken", 0), null)
    assert.equal(scanJsonValue("[1, 2}", 0), null)
    assert.equal(scanJsonValue("plain text", 0), null)
  })
})

describe("parseToolCalls", () => {
  test("parses nested triple backticks inside tool_call JSON string arguments", () => {
    const content = "# Demo\n```js\nconsole.log('hi')\n```\nDone."
    const reply = `我来写入文件：\n\`\`\`tool_call\n${JSON.stringify({ name: "write_file", arguments: { path: "README.md", content } })}\n\`\`\`\n写入完成。`
    const parsed = parseToolCalls(reply, TOOLS)
    assert.equal(parsed.calls.length, 1)
    assert.equal(parsed.calls[0].name, "write_file")
    assert.deepEqual(JSON.parse(parsed.calls[0].arguments), { path: "README.md", content })
    assert.equal(parsed.content, "我来写入文件：\n\n写入完成。")
  })

  test("supports single-line fences including nested backticks", () => {
    const single = '```tool_call {"name":"write_file","arguments":{"content":"```md\\nhi\\n```"}}```'
    const parsed = parseToolCalls(single, TOOLS)
    assert.equal(parsed.calls.length, 1)
    assert.deepEqual(JSON.parse(parsed.calls[0].arguments), { content: "```md\nhi\n```" })
    assert.equal(parsed.content, "")
  })

  test("does not break fence scanning when earlier code block contains inline triple backticks", () => {
    const reply = [
      "```js",
      'const fence = "```"',
      "```",
      "```tool_call",
      '{"name":"shell","arguments":{"command":"pwd"}}',
      "```",
    ].join("\n")
    const parsed = parseToolCalls(reply, TOOLS)
    assert.deepEqual(parsed.calls, [{ name: "shell", arguments: '{"command":"pwd"}' }])
    assert.match(parsed.content, /const fence/)
  })

  test("parses multiple fence-dropped tool_call blocks and preserves trailing prose", () => {
    const reply = [
      "好的，先看再改：",
      "tool_call",
      '{"name":"read","arguments":{"path":"a.txt"}}',
      "tool_call",
      '{"name":"shell","arguments":{"command":"ls"}}',
      "以上是两个调用。",
    ].join("\n")
    const parsed = parseToolCalls(reply, TOOLS)
    assert.deepEqual(parsed.calls, [
      { name: "read", arguments: '{"path":"a.txt"}' },
      { name: "shell", arguments: '{"command":"ls"}' },
    ])
    assert.equal(parsed.content, "好的，先看再改：\n\n以上是两个调用。")
  })

  test("handles malformed and unknown fence-dropped blocks without skipping valid blocks or deleting unparsed labels", () => {
    const malformedFirst = [
      "tool_call",
      "{not valid json",
      "tool_call",
      '{"name":"shell","arguments":{"command":"pwd"}}',
    ].join("\n")
    const p1 = parseToolCalls(malformedFirst, TOOLS)
    assert.deepEqual(p1.calls, [{ name: "shell", arguments: '{"command":"pwd"}' }])
    assert.match(p1.content, /tool_call\n\{not valid json/)

    const unknownFirst = [
      "tool_call",
      '{"name":"unknown_tool","arguments":{}}',
      "tool_call",
      '{"name":"read","arguments":{"path":"b.txt"}}',
    ].join("\n")
    const p2 = parseToolCalls(unknownFirst, TOOLS)
    assert.deepEqual(p2.calls, [{ name: "read", arguments: '{"path":"b.txt"}' }])
    assert.match(p2.content, /tool_call\n\{"name":"unknown_tool"/)

    const consecutive = [
      "tool_call",
      "tool_call",
      '{"name":"shell","arguments":{"command":"whoami"}}',
    ].join("\n")
    const p3 = parseToolCalls(consecutive, TOOLS)
    assert.deepEqual(p3.calls, [{ name: "shell", arguments: '{"command":"whoami"}' }])
    assert.equal(p3.content, "tool_call")
  })

  test("repairs unambiguous underscore/hyphen-stripped and case-mismatched tool names", () => {
    const tools = [
      { type: "function", function: { name: "read_file", parameters: { type: "object" } } },
      { type: "function", function: { name: "run_command", parameters: { type: "object" } } },
      { type: "function", function: { name: "fetch-url", parameters: { type: "object" } } },
    ]
    const reply = [
      "```tool_call",
      '{"name":"readfile","arguments":{"path":"a.txt"}}',
      "```",
      "```tool_call",
      '{"name":"RunCommand","arguments":{"cmd":"ls"}}',
      "```",
      "```tool_call",
      '{"name":"fetchurl","arguments":{"url":"https://example.com"}}',
      "```",
    ].join("\n")
    const parsed = parseToolCalls(reply, tools)
    assert.deepEqual(parsed.calls, [
      { name: "read_file", arguments: '{"path":"a.txt"}' },
      { name: "run_command", arguments: '{"cmd":"ls"}' },
      { name: "fetch-url", arguments: '{"url":"https://example.com"}' },
    ])
    assert.equal(parsed.content, "")
  })

  test("rejects ambiguous fuzzy tool-name matches and unknown names", () => {
    const ambiguousTools = [
      { type: "function", function: { name: "read_file", parameters: { type: "object" } } },
      { type: "function", function: { name: "read-file", parameters: { type: "object" } } },
    ]
    const ambiguousReply = '```tool_call\n{"name":"readfile","arguments":{"path":"a.txt"}}\n```'
    const ambiguous = parseToolCalls(ambiguousReply, ambiguousTools)
    assert.deepEqual(ambiguous.calls, [])
    assert.equal(ambiguous.content, ambiguousReply)

    const exact = parseToolCalls('```tool_call\n{"name":"read-file","arguments":{"path":"a.txt"}}\n```', ambiguousTools)
    assert.deepEqual(exact.calls, [{ name: "read-file", arguments: '{"path":"a.txt"}' }])

    const unknown = parseToolCalls('```tool_call\n{"name":"does_not_exist","arguments":{}}\n```', ambiguousTools)
    assert.deepEqual(unknown.calls, [])
  })
})

describe("stripLabels and stripMuseArtifacts", () => {
  test("stripLabels supports copyOnly mode and CRLF", () => {
    const text = "前文\r\ntool_call\r\nCopy\r\njson\r\n复制代码\r\n正文\r\nCopy code\r\n"
    assert.equal(stripLabels(text, false), "前文\r\n正文\r\n")
    assert.equal(stripLabels(text, true), "前文\r\ntool_call\r\njson\r\n正文\r\n")
  })

  test("stripMuseArtifacts removes widgets and message breaks outside code blocks", () => {
    const input = '你好[[hatch_widget:{"type":"card","items":[1,2]}]]<message_break/>世界\n`[[hatch_widget:keep]]`\n```txt\n<message_break/>\n[[hatch_widget:keep2]]\n```'
    const out = stripMuseArtifacts(input)
    assert.equal(out, '你好世界\n`[[hatch_widget:keep]]`\n```txt\n<message_break/>\n[[hatch_widget:keep2]]\n```')
  })
})

describe("callsAsText, functions, params, toolChoiceName", () => {
  test("callsAsText produces valid JSON even when arguments exceed truncation limit", () => {
    const huge = JSON.stringify({ content: "x".repeat(3000) })
    const text = callsAsText([{ id: "1", type: "function", function: { name: "write_file", arguments: huge } }])
    const match = text.match(/```tool_call\n([\s\S]*?)\n```/)
    assert.ok(match)
    const parsed = JSON.parse(match[1])
    assert.equal(parsed.name, "write_file")
    assert.equal(parsed.arguments._truncated, true)
    assert.equal(typeof parsed.arguments.preview, "string")
    assert.equal(parsed.arguments.preview.length, 1500)
  })

  test("functions filters explicit non-function tool types even with parameters", () => {
    const list = functions([
      { type: "function", function: { name: "bash", parameters: { type: "object" } } },
      { type: "function", name: "read", parameters: { type: "object" } },
      { type: "web_search", name: "search", parameters: { type: "object" } },
      { type: "web_search", function: { name: "search2", parameters: { type: "object" } } },
      { name: "implicit_fn", parameters: { type: "object" } },
    ])
    assert.deepEqual(list.map((f) => f.name), ["bash", "read", "implicit_fn"])
  })

  test("params guards against circular schema references and renders anyOf/oneOf/allOf", () => {
    const node = { type: "object", properties: { name: { type: "string" } }, required: ["name"] }
    node.properties.child = node
    const note = toolsPrompt([
      {
        type: "function",
        function: {
          name: "tree",
          parameters: {
            type: "object",
            properties: {
              root: node,
              value: { anyOf: [{ type: "string" }, { type: "number" }] },
            },
          },
        },
      },
    ])
    assert.match(note, /循环引用/)
    assert.match(note, /value \(string \| number, 可选\)/)
  })

  test("toolChoiceName returns named tool or empty string", () => {
    assert.equal(toolChoiceName(TOOLS, { type: "function", function: { name: "shell" } }), "shell")
    assert.equal(toolChoiceName(TOOLS, { type: "function", name: "read" }), "read")
    assert.equal(toolChoiceName(TOOLS, { type: "function", function: { name: "nope" } }), "")
    assert.equal(toolChoiceName(TOOLS, "required"), "")
    assert.equal(toolChoiceName(TOOLS, "auto"), "")
    assert.equal(toolChoiceName(TOOLS, "none"), "")
    assert.equal(toolChoiceRequired(TOOLS, "required"), "required")
  })

  test("toolsPrompt keeps full descriptions for <= 20 tools and slims them for > 20 tools", () => {
    const longToolDesc = "First line of tool description.\n\n  " + "word ".repeat(60)
    const longParamDesc = "Param line one.\n" + "detail ".repeat(25)
    const makeTool = (i) => ({
      type: "function",
      function: {
        name: `tool_${i}`,
        description: longToolDesc,
        parameters: {
          type: "object",
          required: ["mode"],
          properties: {
            mode: { type: "string", enum: ["fast", "safe"], description: longParamDesc },
            nested: {
              type: "object",
              required: ["flag"],
              properties: {
                flag: { type: "boolean", description: longParamDesc },
              },
            },
          },
        },
      },
    })

    const twenty = Array.from({ length: 20 }, (_, i) => makeTool(i))
    const fullPrompt = toolsPrompt(twenty)
    assert.ok(fullPrompt.includes(longToolDesc.trim()))
    assert.ok(fullPrompt.includes(longParamDesc.trim()))
    assert.doesNotMatch(fullPrompt, /…/)

    const twentyOne = Array.from({ length: 21 }, (_, i) => makeTool(i))
    const slimPrompt = toolsPrompt(twentyOne)
    const toolLine = slimPrompt.split("\n").find((l) => l.startsWith("1. tool_0 — "))
    const modeLine = slimPrompt.split("\n").find((l) => l.includes("- mode ("))
    const flagLine = slimPrompt.split("\n").find((l) => l.includes("- flag ("))
    assert.ok(toolLine && modeLine && flagLine)

    const toolDescPart = toolLine.slice("1. tool_0 — ".length)
    assert.ok(toolDescPart.endsWith("…"))
    assert.ok(toolDescPart.length <= 160, `tool desc length ${toolDescPart.length} > 160`)
    assert.doesNotMatch(toolDescPart, /\n|  /)

    assert.match(modeLine, /- mode \("fast" \| "safe", 必填\) /)
    const modeDescPart = modeLine.split('("fast" | "safe", 必填) ')[1]
    assert.ok(modeDescPart.endsWith("…"))
    assert.ok(modeDescPart.length <= 80, `param desc length ${modeDescPart.length} > 80`)
    assert.doesNotMatch(modeDescPart, /\n|  /)

    assert.match(flagLine, /- flag \(boolean, 必填\) /)
    const flagDescPart = flagLine.split("(boolean, 必填) ")[1]
    assert.ok(flagDescPart.endsWith("…"))
    assert.ok(flagDescPart.length <= 80, `nested param desc length ${flagDescPart.length} > 80`)
  })
})

describe("buildPrompt", () => {
  test("chains prefixKey/nextPrefixKey across normal turns and parallel tool calls", () => {
    const sys = { role: "system", content: "You are helpful." }
    const t1 = buildPrompt([sys, { role: "user", content: "U1" }])
    assert.equal(t1.prefixKey, "")
    assert.ok(t1.nextPrefixKey.length > 10)

    const t2 = buildPrompt([
      sys,
      { role: "user", content: "U1" },
      { role: "assistant", content: "A1" },
      { role: "user", content: "U2" },
    ])
    assert.equal(t2.prefixKey, t1.nextPrefixKey)
    assert.notEqual(t2.nextPrefixKey, t1.nextPrefixKey)

    // Parallel tool call turn chains identically.
    const t2Tool = buildPrompt([
      sys,
      { role: "user", content: "U1" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "c1", type: "function", function: { name: "read", arguments: '{"path":"a"}' } },
          { id: "c2", type: "function", function: { name: "shell", arguments: '{"cmd":"ls"}' } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "alpha" },
      { role: "tool", tool_call_id: "c2", content: "beta" },
    ])
    assert.equal(t2Tool.prefixKey, t1.nextPrefixKey)

    const t3Tool = buildPrompt([
      sys,
      { role: "user", content: "U1" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "c1", type: "function", function: { name: "read", arguments: '{"path":"a"}' } },
          { id: "c2", type: "function", function: { name: "shell", arguments: '{"cmd":"ls"}' } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "alpha" },
      { role: "tool", tool_call_id: "c2", content: "beta" },
      { role: "assistant", content: "A2" },
      { role: "user", content: "U3" },
    ])
    assert.equal(t3Tool.prefixKey, t2Tool.nextPrefixKey)
  })

  test("detects edited history, A->B->A switch, and sub-chat collision", () => {
    const sys = { role: "system", content: "S" }
    const t1 = buildPrompt([sys, { role: "user", content: "U1" }])
    const edited = buildPrompt([sys, { role: "user", content: "U1 edited" }, { role: "assistant", content: "A1" }, { role: "user", content: "U2" }])
    assert.notEqual(edited.prefixKey, t1.nextPrefixKey)

    const subChat = buildPrompt([{ role: "system", content: "Different S" }, { role: "user", content: "U1" }, { role: "assistant", content: "A1" }, { role: "user", content: "U2" }])
    assert.notEqual(subChat.prefixKey, t1.nextPrefixKey)

    const aba = buildPrompt([
      sys,
      { role: "user", content: "U1" },
      { role: "assistant", content: "A1" },
      { role: "user", content: "U2" },
      { role: "assistant", content: "A2" },
      { role: "user", content: "U3" },
    ])
    assert.notEqual(aba.prefixKey, t1.nextPrefixKey)
  })

  test("preserves mid-conversation system message in last without breaking prefixKey", () => {
    const t1 = buildPrompt([{ role: "system", content: "initial" }, { role: "user", content: "U1" }])
    const t2 = buildPrompt([
      { role: "system", content: "initial" },
      { role: "user", content: "U1" },
      { role: "assistant", content: "A1" },
      { role: "system", content: "reply in JSON" },
      { role: "user", content: "U2" },
    ])
    assert.equal(t2.prefixKey, t1.nextPrefixKey)
    assert.equal(t2.last, "[系统补充]\nreply in JSON\n\nU2")
    assert.match(t2.full, /系统补充：\nreply in JSON/)

    const t3 = buildPrompt([
      { role: "system", content: "initial" },
      { role: "user", content: "U1" },
      { role: "assistant", content: "A1" },
      { role: "system", content: "reply in JSON" },
      { role: "user", content: "U2" },
      { role: "assistant", content: '{"ok":true}' },
      { role: "user", content: "U3" },
    ])
    assert.equal(t3.prefixKey, t2.nextPrefixKey)
    assert.equal(t3.last, "U3")
  })

  test("respects reserveChars, shrinks system first, and never drops the latest user message", () => {
    const p = buildPrompt([
      { role: "system", content: "S".repeat(5000) },
      { role: "user", content: "old question ".repeat(100) },
      { role: "assistant", content: "old answer ".repeat(100) },
      { role: "user", content: "FINAL_UNIQUE_USER_MESSAGE" },
    ], { maxChars: 2500, reserveChars: 500 })
    assert.ok(p.full.length <= 2000, `expected <= 2000, got ${p.full.length}`)
    assert.match(p.full, /FINAL_UNIQUE_USER_MESSAGE/)
    assert.equal(p.last, "FINAL_UNIQUE_USER_MESSAGE")
  })

  test("trims whole blocks so a tool_result is not orphaned from its tool_call", () => {
    const msgs = [
      { role: "user", content: "first " + "x".repeat(800) },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"p":"1"}' } }] },
      { role: "tool", tool_call_id: "c1", content: "res1 " + "y".repeat(800) },
      { role: "assistant", content: "", tool_calls: [{ id: "c2", type: "function", function: { name: "read", arguments: '{"p":"2"}' } }] },
      { role: "tool", tool_call_id: "c2", content: "res2_keep" },
    ]
    const p = buildPrompt(msgs, { maxChars: 1200, maxTurns: 10 })
    assert.match(p.full, /res2_keep/)
    assert.match(p.full, /"p":"2"/)
    assert.doesNotMatch(p.full, /res1 /)
  })
})
