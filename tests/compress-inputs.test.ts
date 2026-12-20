import assert from "node:assert/strict"
import test from "node:test"
import type { Message } from "@opencode/ai/schema/messages"
import type { PluginConfig } from "../lib/config"
import { shortenCompressSummaries } from "../lib/v2/compress-inputs"
import { shortenSummaryForView, summaryHash } from "../lib/compress/summary"

const config = { compress: { protectedTools: [] } } as unknown as PluginConfig
const prose = "Synthetic decision and acceptance evidence. ".repeat(100)
function fixture(result = "text"): Message[] {
    return [
        { id: "source", role: "user", content: [{ type: "text", text: "Source" }] },
        {
            id: "latest",
            role: "assistant",
            content: [
                {
                    type: "reasoning",
                    text: "opaque",
                    providerMetadata: {
                        anthropic: { signature: "signature" },
                        openai: { itemId: "rs_latest", reasoningEncryptedContent: "enc-latest" },
                    },
                },
                {
                    type: "tool-call",
                    id: "call",
                    name: "compress",
                    input: {
                        topic: "Decision",
                        content: [
                            { startId: "m1", endId: "m2", summary: prose },
                            { startId: "m3", endId: "m3", summary: "Short" },
                        ],
                    },
                },
            ],
        },
        {
            role: "tool",
            content: [
                {
                    type: "tool-result",
                    id: "call",
                    name: "compress",
                    result: { type: result, value: result === "content" ? [] : "Result" },
                },
            ],
        },
    ] as Message[]
}
function summary(messages: Message[]) {
    return (messages[1]!.content[1] as any).input.content[0].summary
}
function freeze(value: any): void {
    if (value && typeof value === "object") {
        Object.freeze(value)
        for (const child of Object.values(value)) freeze(child)
    }
}
for (const result of ["text", "json", "content"])
    test(`latest successful compress shortened once, without mutation: ${result}`, () => {
        const native = fixture(result)
        const before = structuredClone(native)
        freeze(native)
        const out = shortenCompressSummaries(native, config)
        assert.equal(summary(out), shortenSummaryForView(prose))
        assert.deepEqual(shortenCompressSummaries(out, config), out)
        assert.equal(shortenCompressSummaries(out, config)[1], out[1])
        assert.deepEqual(native, before)
        assert.equal(out[0], native[0])
        assert.equal(out[2], native[2])
        assert.equal(out[1]!.content[0], native[1]!.content[0])
        assert.equal(
            (out[1]!.content[1] as any).input.content[1],
            (native[1]!.content[1] as any).input.content[1],
        )
        assert.equal(out.length, native.length)
    })

test("failed, unpaired, malformed and protected calls retain their arguments and objects", () => {
    for (const native of [
        fixture("error"),
        fixture().slice(0, 2),
        fixture().map((message) =>
            message.role === "tool"
                ? {
                      ...message,
                      content: message.content.map((part) => ({ ...part, name: "other" })),
                  }
                : message,
        ),
    ]) {
        const out = shortenCompressSummaries(native as Message[], config)
        assert.deepEqual(out, native)
        out.forEach((message, i) => assert.equal(message, native[i]))
    }
    const native = fixture()
    assert.equal(
        shortenCompressSummaries(native, {
            compress: { protectedTools: ["comp*"] },
        } as unknown as PluginConfig),
        native,
    )
    for (const input of [null, {}, { content: null }, { content: [null, { summary: 123 }] }]) {
        const malformed = fixture()
        ;(malformed[1]!.content[1] as any).input = input
        assert.equal(shortenCompressSummaries(malformed, config)[1], malformed[1])
    }
})

test("shortening honours 200 characters and word boundaries; fingerprints remain lossless", () => {
    for (const length of [0, 1, 199, 200])
        assert.equal(shortenSummaryForView("x".repeat(length)), "x".repeat(length))
    assert.equal(
        shortenSummaryForView("word ".repeat(100)),
        "word ".repeat(40).trimEnd() +
            " … [Display preview only. Original argument retained in full. This is normal, not a compression failure.]",
    )
    const samples = ["\ud800", "\ud801", "\udc00", "\ufffd", "\ud800x\udc00", "\ufffdx\ufffd"]
    assert.equal(new Set(samples.map(summaryHash)).size, samples.length)
})

async function wire(messages: Message[]) {
    const dist = "../node_modules/@opencode/ai/dist"
    const { Effect } = await import("effect")
    const { ai } = await import("@opencode/ai/effect")
    const { Auth } = await import("@opencode/ai/route")
    const { compileRequest } = await import(`${dist}/route/client.js`)
    const bodies: Record<string, any[]> = {}
    for (const name of ["openai-responses", "anthropic-messages"]) {
        const { route } = await import(`${dist}/protocols/${name}.js`)
        const model = route
            .with({ endpoint: { baseURL: "https://x.test/v1/" }, auth: Auth.bearer("t") })
            .model({ id: "m" })
        const prepared: any = await Effect.runPromise(
            compileRequest(ai.request({ model, messages, maxTokens: 10 } as any)),
        )
        bodies[name] = prepared.body.input ?? prepared.body.messages
    }
    return bodies
}
test("real Anthropic and OpenAI converters preserve latest reasoning and call/result pairing", async () => {
    const native = fixture()
    const before = await wire(native)
    const after = await wire(shortenCompressSummaries(native, config))
    const anthropic = after["anthropic-messages"]!
    const assistant = anthropic.find((message) => message.role === "assistant")
    const original = before["anthropic-messages"]!.find((message) => message.role === "assistant")
    assert.deepEqual(
        assistant.content.find((part: any) => part.type === "thinking"),
        original.content.find((part: any) => part.type === "thinking"),
    )
    assert.equal(
        assistant.content.find((part: any) => part.type === "thinking").signature,
        "signature",
    )
    const call = assistant.content.find((part: any) => part.type === "tool_use")
    assert.equal(call.input.content[0].summary, shortenSummaryForView(prose))
    assert.ok(
        anthropic.some((message) =>
            message.content.some((part: any) => part.tool_use_id === call.id),
        ),
    )
    const openai = after["openai-responses"]!
    assert.deepEqual(
        openai.find((item) => item.type === "reasoning"),
        before["openai-responses"]!.find((item) => item.type === "reasoning"),
    )
    assert.ok(openai.some((item) => item.type === "reasoning" && item.id === "rs_latest"))
    const fn = openai.find((item) => item.type === "function_call")
    assert.equal(JSON.parse(fn.arguments).content[0].summary, shortenSummaryForView(prose))
    assert.ok(
        openai.some((item) => item.type === "function_call_output" && item.call_id === fn.call_id),
    )
})
