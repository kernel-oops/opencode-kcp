import assert from "node:assert/strict"
import test from "node:test"
import fs from "node:fs/promises"
import { join, resolve } from "node:path"
import { formatMessageRef, formatBlockRef } from "../lib/message-ids"
import { shortenSummaryForView } from "../lib/compress/summary"

const root = await fs.mkdtemp(resolve(".impl-private/prefix-"))
for (const key of [
    "HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "TMPDIR",
    "OPENCODE_CONFIG_DIR",
]) {
    process.env[key] = join(root, key)
    await fs.mkdir(process.env[key]!, { recursive: true })
}
test.after(() => fs.rm(root, { recursive: true, force: true }))
const plugin = process.env.DCP_PACKAGE_ENTRY
    ? (await import(process.env.DCP_PACKAGE_ENTRY)).default
    : await import("../lib/v2/index")

async function script(provider: string, nudgeForce: string) {
    const directory = join(root, `${provider}-${nudgeForce}`)
    await fs.mkdir(join(directory, ".opencode"), { recursive: true })
    await fs.writeFile(
        join(directory, ".opencode/dcp.jsonc"),
        JSON.stringify({
            autoUpdate: false,
            pruneNotification: "off",
            commands: { enabled: false },
            experimental: { allowSubAgents: true },
            compress: {
                mode: "range",
                permission: "allow",
                nudgeForce,
                minContextLimit: 70_000,
                maxContextLimit: 80_000,
                summaryBuffer: false,
                nudgeFrequency: 3,
                iterationNudgeThreshold: 1,
                protectUserMessages: false,
                protectTags: false,
            },
            strategies: { deduplication: { enabled: false }, purgeErrors: { enabled: false } },
        }),
    )
    // Same native model identity: only its registered provider package differs.
    const model = { providerID: "fixture", id: "fixture" }
    const session = {
        id: `prefix-${provider}-${nudgeForce}`,
        agent: "build",
        model,
        permissions: [],
    }
    const entries: any[] = []
    const hooks: Record<string, any> = {}
    let compress: any
    const stop = await plugin.setup({
        location: { directory },
        session: {
            get: async () => structuredClone(session),
            context: async () => structuredClone(entries),
            hook: async (kind: string, callback: any) => {
                hooks[kind] = callback
            },
        },
        agent: { get: async () => ({ data: { permissions: [] } }) },
        model: {
            transform: async (callback: any) =>
                callback({
                    list: () => [
                        {
                            ...model,
                            limit: { context: 1_000_000 },
                            package: `@opencode/ai/providers/${provider}`,
                        },
                    ],
                }),
            // The settled catalogue, which decides the package at request time.
            list: async () => ({
                data: [{ ...model, package: `@opencode/ai/providers/${provider}` }],
            }),
        },
        tool: {
            transform: async (callback: any) =>
                callback({
                    add: (value: any) => {
                        compress = value
                    },
                }),
        },
        rpc: { register: async () => {} },
    } as any)
    const captures: any[] = []
    let previous: any,
        afterCompress = false
    const user = (id: string, text: string) =>
        entries.push({ id, type: "user", text, time: { created: entries.length + 1 } })
    function assistant(id: string, tokens: number, content: any[]) {
        entries.push({
            id,
            type: "assistant",
            agent: "build",
            model,
            time: { created: entries.length + 1, completed: entries.length + 2 },
            tokens: { input: tokens - 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
            content: [{ type: "reasoning", text: "Opaque reasoning" }, ...content],
        })
    }
    function tool(id: string, name: string, input: any, text: string, failed = false) {
        return {
            type: "tool",
            id,
            name,
            state: failed
                ? { status: "error", input, error: text }
                : { status: "completed", input, content: [{ type: "text", text }] },
        }
    }
    function native() {
        return entries.flatMap((entry): any[] => {
            if (entry.type === "user")
                return [
                    { id: entry.id, role: "user", content: [{ type: "text", text: entry.text }] },
                ]
            const content: any[] = [],
                results: any[] = []
            for (const part of entry.content) {
                if (part.type !== "tool") {
                    content.push({
                        ...part,
                        ...(part.type === "reasoning" ? { encrypted: "signature" } : {}),
                    })
                    continue
                }
                content.push({
                    type: "tool-call",
                    id: part.id,
                    name: part.name,
                    input: structuredClone(part.state.input),
                })
                results.push({
                    type: "tool-result",
                    id: part.id,
                    name: part.name,
                    result:
                        part.state.status === "error"
                            ? { type: "error", value: part.state.error }
                            : { type: "text", value: part.state.content[0].text },
                })
            }
            return [
                { id: entry.id, role: "assistant", content },
                ...(results.length ? [{ role: "tool", content: results }] : []),
            ]
        })
    }
    async function capture() {
        const original = native(),
            before = structuredClone(original)
        const event: any = {
            sessionID: session.id,
            agent: "build",
            model,
            system: [{ text: "Fixed system" }],
            tools: { compress: {} },
            messages: original,
        }
        await hooks.context(event)
        assert.deepEqual(original, before, "native arguments not mutated")
        if (previous) {
            assert.deepEqual(event.system, previous.system, "system stays byte-identical")
            if (!afterCompress)
                assert.deepEqual(
                    event.messages.slice(0, previous.messages.length),
                    previous.messages,
                    `prefix before ${entries.at(-1).id}`,
                )
        }
        assert.doesNotMatch(JSON.stringify(event.messages), /Observed next-prompt input usage/)
        captures.push(structuredClone(event))
        previous = structuredClone(event)
        afterCompress = false
        return event
    }
    async function execute(id: string, input: any, parallel = false) {
        const result = await compress.execute(input, {
            id,
            sessionID: session.id,
            messageID: `origin-${id}`,
            agent: "build",
            progress: async () => {},
        })
        assistant(`origin-${id}`, 90_000, [
            tool(id, "compress", input, result.content),
            ...(parallel ? [tool(`other-${id}`, "read", { path: "fixture" }, "Other result")] : []),
        ])
        afterCompress = true
        const event = await capture()
        const call = event.messages
            .find((message: any) => message.id === `origin-${id}`)
            .content.find((part: any) => part.type === "tool-call")
        assert.equal(
            call.input.content[0].summary,
            shortenSummaryForView(input.content[0].summary),
            "latest call already shortened",
        )
        return event
    }
    const ref = (index: number) => formatMessageRef(index, "compact")
    try {
        user("user", "Investigate")
        assistant("source", 75_000, [
            tool(
                "read-source",
                "read",
                { path: "fixture" },
                "Closed source evidence. ".repeat(7000),
            ),
        ])
        const before = await capture()
        assert.match(JSON.stringify(before.messages), /Context status at this reminder/)
        const summary = "Current outcome and durable evidence. ".repeat(30)
        await execute("alone", {
            topic: "Closed work",
            content: [{ startId: ref(1), endId: ref(2), summary }],
        })
        assistant("followup", 90_000, [{ type: "text", text: "Carry on" }])
        await capture()
        user(
            "report",
            '<subagent sessionID="child-fixture" state="completed">\nIndependent report, retain verbatim.\n</subagent>',
        )
        await capture()
        user("cross", "[cross-session message from peer] Evidence is available.")
        await capture()
        assistant("below", 1_000, [{ type: "text", text: "Below min" }])
        await capture()
        user("turn2", "Next request")
        await capture()
        assistant("failed", 90_000, [
            tool("failed", "compress", { content: [{ summary }] }, "Rejected", true),
        ])
        await capture()
        user("turn3", "Continue again")
        await capture()
        assistant("new-tail", 90_000, [
            { type: "text", text: "Another closed investigation. ".repeat(6000) },
        ])
        const tail = await capture()
        const sourceText = tail.messages
            .find((message: any) => message.id === "new-tail")
            .content.find((part: any) => part.type === "text").text
        const end = sourceText.match(/@[1-9]\d*@/g)?.at(-1)
        assert.ok(end)
        // Report through the raw tail: compression retains a worker locator.
        const reportText = tail.messages.find((message: any) => message.id === "report").content[0]
            .text
        const start = reportText.match(/@[1-9]\d*@/g)?.at(-1)
        assert.ok(start)
        const shrunken = await execute(
            "parallel",
            { topic: "Tail", content: [{ startId: start, endId: end, summary }] },
            true,
        )
        const protectedReport = entries.find((entry) => entry.id === "report").text
        assert.ok(
            !JSON.stringify(shrunken.messages).includes(
                JSON.stringify(protectedReport).slice(1, -1),
            ),
        )
        assert.match(JSON.stringify(shrunken.messages), /child-fixture \| completed \|/)
        assert.ok(
            JSON.stringify(tail.messages).length - JSON.stringify(shrunken.messages).length >=
                "Another closed investigation. ".repeat(6000).length -
                    summary.length -
                    protectedReport.length -
                    10_000,
        )
        assert.doesNotMatch(JSON.stringify(shrunken.messages), /Context status at this reminder/)
        assistant("after-parallel", 90_000, [{ type: "text", text: "Still quiet" }])
        await capture()
        const block = formatBlockRef(2, "compact")
        await execute("rewrite", {
            topic: "Shorter tail",
            content: [
                {
                    startId: block,
                    endId: block,
                    summary: "Current outcome retained.",
                    rewrite: true,
                },
            ],
        })
        assistant("after-rewrite", 1_000, [{ type: "text", text: "Final" }])
        await capture()
        user("turn4", "Final turn")
        await capture()
        // Session ids differ, but none are rendered into the outgoing provider view.
        return captures.map(({ messages, system }) => ({ messages, system }))
    } finally {
        stop?.()
    }
}

// OpenAI views differ only by reasoning dropped inside compressed history (lib/v2/reasoning.ts).
const withoutReasoning = (value: unknown) =>
    JSON.parse(JSON.stringify(value), (_key, item) =>
        Array.isArray(item) ? item.filter((part) => part?.type !== "reasoning") : item,
    )
const reasoningCount = (value: unknown) =>
    JSON.stringify(value).split('"type":"reasoning"').length - 1

test("public context prefix stable across reports, compress calls and thresholds, on both providers", async () => {
    for (const mode of ["strong", "soft"]) {
        const anthropic = await script("anthropic", mode)
        const openai = await script("openai", mode)
        assert.deepEqual(withoutReasoning(openai), withoutReasoning(anthropic))
        const last = (captures: any[]) => captures.at(-1).messages
        assert.ok(
            reasoningCount(last(openai)) < reasoningCount(last(anthropic)),
            "OpenAI drops some",
        )
        assert.ok(reasoningCount(last(openai)) > 0, "OpenAI keeps the current turn")
    }
})
