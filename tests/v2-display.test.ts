import assert from "node:assert/strict"
import test from "node:test"
import { createFrameFilter, hideKcpContext, scrubResponse } from "../lib/v2/display"

const opening = "\u003cdcp-system-reminder>"
const source = `Before\n${opening}private guidance\u003c/dcp-system-reminder>\nAfter\n@123@`

test("ported TUI marker filter preserves the source and ordinary text", () => {
    assert.equal(hideKcpContext(source), "Before\n\nAfter")
    assert.ok(source.includes(opening))
    assert.ok(source.includes("@123@"))
    assert.equal(hideKcpContext(`Before\n${opening}partial`), "Before\n")
    assert.equal(hideKcpContext("Before \u003cdcp-system-rem", true), "Before ")
    assert.equal(hideKcpContext("Before @12", true), "Before")
    assert.equal(hideKcpContext("Email @"), "Email @")
    assert.equal(hideKcpContext("Before @123@ [hi"), "Before")
    assert.equal(hideKcpContext("Before @blocked@ [high]"), "Before")
    assert.equal(
        hideKcpContext("Email a@example.com and use @123@ inside text"),
        "Email a@example.com and use  inside text",
    )
})

const frame = (type: string, value: Record<string, unknown>) =>
    JSON.stringify({ type, item_id: "item_1", content_index: 0, ...value })
test("Responses streaming withholds every partial marker split and scrubs authoritative completion", () => {
    for (const text of [
        source,
        "Before @blocked@ [high] After",
        "Before @b12@ After",
        "Before @12@ After",
        `Before ${opening}partial`,
    ]) {
        const filter = createFrameFilter()
        let streamed = ""
        for (const character of text) {
            const [output] = filter(frame("response.output_text.delta", { delta: character }))
            streamed += JSON.parse(output!).delta
            assert.ok(
                !streamed.includes("@12") &&
                    !streamed.includes("@b12") &&
                    !streamed.includes("@blocked"),
            )
            assert.ok(!streamed.includes("<dcp") && !streamed.includes("private guidance"))
        }
        const [done] = filter(frame("response.output_text.done", { text }))
        assert.equal(JSON.parse(done!).text, hideKcpContext(text))
        assert.ok(hideKcpContext(text).startsWith(streamed))
    }
})

test("Responses completion objects and reasoning are scrubbed, tools and signatures are unchanged", () => {
    const filter = createFrameFilter()
    const call = { type: "function_call", arguments: JSON.stringify({ text: source }) }
    const [result] = filter(
        JSON.stringify({
            type: "response.completed",
            response: {
                output: [
                    { type: "message", content: [{ type: "output_text", text: source }] },
                    {
                        type: "reasoning",
                        summary: [{ type: "summary_text", text: source }],
                        encrypted_content: source,
                    },
                    call,
                ],
            },
        }),
    )
    const output = JSON.parse(result!).response.output
    assert.equal(output[0].content[0].text, hideKcpContext(source))
    assert.equal(output[1].summary[0].text, hideKcpContext(source))
    assert.equal(output[1].encrypted_content, source)
    assert.deepEqual(output[2], call)
    assert.deepEqual(filter("not json"), ["not json"])
    assert.deepEqual(filter('{"type":"ping"}'), ['{"type":"ping"}'])
})

test("Anthropic and chat stream partitions preserve valid trailing punctuation and tool arguments", () => {
    for (const text of [source, "Email @", "a@example.com", "ordinary text "]) {
        const anthropic = createFrameFilter()
        let output = ""
        for (const character of text) {
            output += JSON.parse(
                anthropic(
                    JSON.stringify({
                        type: "content_block_delta",
                        index: 0,
                        delta: { type: "text_delta", text: character },
                    }),
                )[0]!,
            ).delta.text
        }
        const stop = anthropic('{"type":"content_block_stop","index":0}')
        for (const item of stop.slice(0, -1)) output += JSON.parse(item).delta.text
        assert.equal(output, hideKcpContext(text))
        const chat = createFrameFilter()
        let content = ""
        for (const character of text)
            content += JSON.parse(
                chat(
                    JSON.stringify({ choices: [{ index: 0, delta: { content: character } }] }),
                )[0]!,
            ).choices[0].delta.content
        content +=
            JSON.parse(
                chat(
                    JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
                )[0]!,
            ).choices[0].delta.content ?? ""
        assert.equal(content, hideKcpContext(text))
    }
    const tool = JSON.stringify({
        type: "content_block_delta",
        index: 2,
        delta: { type: "input_json_delta", partial_json: source },
    })
    assert.deepEqual(createFrameFilter()(tool), [tool])
})

test("SSE arbitrary byte boundaries, multiline data and end without a blank line", async () => {
    const events = [...source].map(
        (delta) => `data: ${frame("response.output_text.delta", { delta })}\r\n\r\n`,
    )
    events.push(`data: ${frame("response.output_text.done", { text: source })}`)
    const bytes = new TextEncoder().encode(events.join(""))
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
            controller.close()
        },
    })
    const response = (await scrubResponse(
        new Response(body, {
            headers: {
                "content-type": "text/event-stream",
                "content-length": String(bytes.length),
                "x-fixture": "yes",
            },
        }),
    ))!
    assert.equal(response.headers.get("content-length"), null)
    assert.equal(response.headers.get("x-fixture"), "yes")
    const result = await response.text()
    assert.ok(!result.includes("private guidance"))
    const done = result
        .split(/\r\n|\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice(5)))
        .at(-1)
    assert.equal(done.text, hideKcpContext(source))
    assert.equal(
        await scrubResponse(
            new Response("json", { headers: { "content-type": "application/json" } }),
        ),
        undefined,
    )
})

test("reasoning suffix, final-only JSON and Gemini final-without-content preserve ordinary text", async () => {
    const reasoning = createFrameFilter()
    const first = JSON.parse(
        reasoning(frame("response.reasoning_summary_text.delta", { delta: "Email @" }))[0]!,
    )
    const last = JSON.parse(
        reasoning(frame("response.reasoning_summary_text.done", { text: "Email @" }))[0]!,
    )
    assert.equal(first.delta + last.delta, "Email @")
    assert.equal(last.type, "response.reasoning_summary_text.delta")
    const gemini = createFrameFilter()
    const a = JSON.parse(
        gemini(
            JSON.stringify({
                candidates: [{ index: 0, content: { parts: [{ text: "Email @" }] } }],
            }),
        )[0]!,
    )
    const b = JSON.parse(
        gemini(JSON.stringify({ candidates: [{ index: 0, finishReason: "STOP" }] }))[0]!,
    )
    assert.equal(
        a.candidates[0].content.parts[0].text + b.candidates[0].content.parts[0].text,
        "Email @",
    )
    const response = await scrubResponse(
        new Response(
            JSON.stringify({ type: "message", content: [{ type: "text", text: source }] }),
            { headers: { "content-type": "application/json" } },
        ),
    )
    assert.equal((await response!.json()).content[0].text, hideKcpContext(source))
    const chat = createFrameFilter()
    const c = JSON.parse(
        chat(JSON.stringify({ choices: [{ index: 0, delta: { content: "Email @" } }] }))[0]!,
    )
    const d = JSON.parse(
        chat(JSON.stringify({ choices: [{ index: 0, finish_reason: "stop" }] }))[0]!,
    )
    assert.equal(c.choices[0].delta.content + d.choices[0].delta.content, "Email @")
})

test("signed Anthropic thinking and Gemini thought parts remain byte-for-byte unchanged", async () => {
    const filter = createFrameFilter()
    const thinking = [
        {
            type: "content_block_start",
            index: 0,
            content_block: { type: "thinking", thinking: source, signature: "original" },
        },
        {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: source },
        },
        {
            type: "content_block_delta",
            index: 0,
            delta: { type: "signature_delta", signature: "original" },
        },
        { type: "content_block_stop", index: 0 },
    ].map((item) => JSON.stringify(item))
    for (const input of thinking) assert.deepEqual(filter(input), [input])
    const body = JSON.stringify({
        type: "message",
        content: [{ type: "thinking", thinking: source, signature: "original" }],
    })
    assert.equal(
        await scrubResponse(
            new Response(body, { headers: { "content-type": "application/json" } }),
        ),
        undefined,
    )
    const thought = { text: source, thought: true, thoughtSignature: "original" }
    const input = JSON.stringify({ candidates: [{ index: 0, content: { parts: [thought] } }] })
    assert.deepEqual(filter(input), [input])
    const a = JSON.parse(
        filter(
            JSON.stringify({
                candidates: [{ index: 0, content: { parts: [thought, { text: "Before @" }] } }],
            }),
        )[0]!,
    )
    const b = JSON.parse(
        filter(
            JSON.stringify({
                candidates: [
                    { index: 0, finishReason: "STOP", content: { parts: [{ text: "12@ After" }] } },
                ],
            }),
        )[0]!,
    )
    assert.deepEqual(a.candidates[0].content.parts[0], thought)
    assert.equal(
        a.candidates[0].content.parts[1].text +
            b.candidates[0].content.parts.map((part: { text: string }) => part.text).join(""),
        "Before  After",
    )
})

test("Responses output and refusal finals flush suffixes as deltas, not ignored done text", () => {
    for (const kind of ["output_text", "refusal", "reasoning_summary_text"]) {
        for (const text of [
            "Email @",
            "Email @12",
            "Email @b",
            "Before \u003cdcp-system-rem",
            "ordinary text ",
            source,
        ]) {
            const filter = createFrameFilter()
            let joined = ""
            for (const character of text)
                joined += JSON.parse(
                    filter(frame(`response.${kind}.delta`, { delta: character }))[0]!,
                ).delta
            const done = JSON.parse(
                filter(
                    frame(`response.${kind}.done`, {
                        [kind === "refusal" ? "refusal" : "text"]: text,
                    }),
                )[0]!,
            )
            assert.equal(done.type, `response.${kind}.delta`)
            joined += done.delta
            assert.equal(joined, hideKcpContext(text))
        }
    }
})

test("ordinary non-streaming chat and Gemini JSON are not replaced", async () => {
    for (const body of [
        {
            choices: [
                {
                    index: 0,
                    finish_reason: "stop",
                    message: { role: "assistant", content: "Email @" },
                },
            ],
        },
        {
            candidates: [
                { index: 0, finishReason: "STOP", content: { parts: [{ text: "Email @" }] } },
            ],
        },
    ]) {
        assert.equal(
            await scrubResponse(
                new Response(JSON.stringify(body), {
                    headers: { "content-type": "application/json" },
                }),
            ),
            undefined,
        )
    }
})
