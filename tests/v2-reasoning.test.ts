import assert from "node:assert/strict"
import test from "node:test"
import fs from "node:fs/promises"
import { join, resolve } from "node:path"
import { formatMessageRef } from "../lib/message-ids"
import { isOpenAIPackage, withoutEarlierReasoning } from "../lib/v2/reasoning"

const root = await fs.mkdtemp(resolve(".impl-private/reasoning-"))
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

const meta = (itemId: string, extra: Record<string, unknown> = {}) => ({
    openai: { itemId, ...extra },
})
const reasoning = (n: string) => ({
    type: "reasoning",
    text: `summary ${n}`,
    providerMetadata: meta(`rs_${n}`, { reasoningEncryptedContent: `enc_${n}` }),
})
const assistantMessage = (id: string, withReasoning = true): any => ({
    id,
    role: "assistant",
    content: [
        ...(withReasoning ? [reasoning(id)] : []),
        {
            type: "text",
            text: `text ${id}`,
            providerMetadata: meta(`msg_${id}`, { phase: "commentary" }),
        },
        {
            type: "tool-call",
            id: `call_${id}`,
            name: "read",
            input: {},
            providerMetadata: meta(`fc_${id}`),
        },
    ],
})
const toolMessage = (id: string): any => ({
    role: "tool",
    content: [
        {
            type: "tool-result",
            id: `call_${id}`,
            name: "read",
            result: { type: "text", value: "ok" },
        },
    ],
})
const entry = (id: string, type: string) => ({ id, type })

test("isOpenAIPackage: OpenAI provider packages only", () => {
    assert.equal(isOpenAIPackage("@opencode/ai/providers/openai"), true)
    assert.equal(isOpenAIPackage("@opencode/ai/providers/openai/chat"), true)
    assert.equal(isOpenAIPackage("@opencode/ai/providers/openai-compatible"), false)
    assert.equal(isOpenAIPackage("@opencode/ai/providers/anthropic"), false)
    assert.equal(isOpenAIPackage(undefined), false)
})

test("earlier-turn reasoning and its item IDs are dropped inside compressed history only", () => {
    const entries: any[] = [
        entry("u1", "user"),
        entry("a1", "assistant"),
        entry("a2", "assistant"),
        entry("s1", "synthetic"),
        entry("a3", "assistant"),
        entry("u2", "user"),
        entry("a4", "assistant"),
        entry("a5", "assistant"),
    ]
    const messages: any[] = [
        { id: "u1", role: "user", content: [{ type: "text", text: "go" }] },
        assistantMessage("a1"),
        toolMessage("a1"),
        assistantMessage("a2", false),
        { id: "s1", role: "user", content: [{ type: "text", text: "callback" }] },
        assistantMessage("a3"),
        { role: "system", content: [{ type: "text", text: "notice" }] },
        { id: "u2", role: "user", content: [{ type: "text", text: "next" }] },
        assistantMessage("a4"),
        toolMessage("a4"),
        assistantMessage("a5"),
    ]
    const before = structuredClone(messages)
    // A block covers through a4: the latest turn opener before it is u2, so a1 and a3 lose reasoning.
    const out = withoutEarlierReasoning(messages, entries, (id) => id === "a4", true) as any[]
    assert.deepEqual(messages, before, "input is not mutated")
    for (const at of [1, 5]) {
        assert.equal(
            out[at].content.some((part: any) => part.type === "reasoning"),
            false,
        )
        assert.deepEqual(out[at].content[0].providerMetadata, { openai: { phase: "commentary" } })
        assert.equal("providerMetadata" in out[at].content[1], false)
        assert.equal(out[at].content[1].id, `call_${out[at].id}`)
    }
    // No reasoning: nothing to drop, IDs stay. Tool, user and system messages are never touched.
    for (const at of [0, 2, 3, 4, 6, 7, 9]) assert.equal(out[at], messages[at])
    // The turn the boundary falls in, and everything after it, keeps its reasoning byte for byte.
    assert.equal(out[8], messages[8])
    assert.equal(out[10], messages[10])
    // Idempotent; nothing without a block, before the first turn, or for other providers.
    assert.deepEqual(
        withoutEarlierReasoning(out, entries, (id) => id === "a4", true),
        out,
    )
    assert.equal(
        withoutEarlierReasoning(messages, entries, () => false, true),
        messages,
    )
    assert.equal(
        withoutEarlierReasoning(messages, entries, (id) => id === "a2", true),
        messages,
    )
    assert.equal(
        withoutEarlierReasoning(messages, entries, (id) => id === "a4", false),
        messages,
    )
    // A block ending before u2 moves the boundary back to s1: only a1 loses reasoning.
    const partial = withoutEarlierReasoning(messages, entries, (id) => id === "a3", true) as any[]
    assert.equal(
        partial[1].content.some((part: any) => part.type === "reasoning"),
        false,
    )
    assert.equal(partial[5], messages[5])
})

test("byte stability: new turns and messages change nothing; only coverage moves the boundary", () => {
    const entries: any[] = [entry("u1", "user"), entry("a1", "assistant")]
    const messages: any[] = [
        { id: "u1", role: "user", content: [{ type: "text", text: "go" }] },
        assistantMessage("a1"),
    ]
    let covered = new Set<string>()
    const render = () =>
        JSON.stringify(withoutEarlierReasoning(messages, entries, (id) => covered.has(id), true))
    const add = (id: string, type: string) => {
        entries.push(entry(id, type))
        messages.push(
            type === "assistant"
                ? assistantMessage(id)
                : { id, role: "user", content: [{ type: "text", text: id }] },
        )
    }
    let previous = render()
    for (const [id, type] of [
        ["a2", "assistant"],
        ["u2", "user"],
        ["a3", "assistant"],
        ["s1", "synthetic"],
        ["a4", "assistant"],
    ]) {
        add(id, type)
        const next = render()
        assert.equal(next.startsWith(previous.slice(0, -1)), true, `prefix kept after ${id}`)
        previous = next
    }
    assert.equal(previous.includes("enc_a1"), true, "no block yet: everything kept")
    covered = new Set(["a3"])
    const compressed = render()
    assert.equal(compressed.includes("enc_a1") || compressed.includes("enc_a2"), false)
    assert.equal(compressed.includes("enc_a3") && compressed.includes("enc_a4"), true)
    add("u3", "user")
    add("a5", "assistant")
    assert.equal(
        render().startsWith(compressed.slice(0, -1)),
        true,
        "stable again after the compress",
    )
})

test("context hook: after a compress, the settled OpenAI package drops earlier-turn reasoning, others keep it", async () => {
    const directory = join(root, "hook")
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
                minContextLimit: 900_000,
                maxContextLimit: 950_000,
                summaryBuffer: false,
                protectUserMessages: false,
                protectTags: false,
            },
            strategies: { deduplication: { enabled: false }, purgeErrors: { enabled: false } },
        }),
    )
    const OPENAI = "@opencode/ai/providers/openai"
    const ANTHROPIC = "@opencode/ai/providers/anthropic"
    // What model.transform sees: drafts without their own package, the provider's package only.
    const providers: Record<string, string> = { openai: OPENAI, anthropic: ANTHROPIC }
    // What core settles after every transform (config `models[id].package` is applied late).
    // `settled: undefined` = absent from model.list().
    const models = [
        { providerID: "openai", id: "gpt-x", settled: OPENAI, strip: true },
        { providerID: "anthropic", id: "claude-x", settled: ANTHROPIC, strip: false },
        { providerID: "openai", id: "claude-late", settled: ANTHROPIC, strip: false },
        { providerID: "anthropic", id: "gpt-late", settled: OPENAI, strip: true },
        { providerID: "openai", id: "ghost", settled: undefined, strip: false },
    ]
    // Run every case, then report all failures together.
    const failures: string[] = []
    for (const model of models) {
        const ref = { providerID: model.providerID, id: model.id }
        const label = `${model.providerID}/${model.id}`
        const session = {
            id: `reasoning-${model.providerID}-${model.id}`,
            agent: "build",
            model: ref,
            permissions: [],
        }
        const entries: any[] = []
        const user = (id: string) =>
            entries.push({ id, type: "user", text: id, time: { created: entries.length } })
        const assistant = (id: string, content: any[] = []) =>
            entries.push({
                id,
                type: "assistant",
                agent: "build",
                model: ref,
                time: { created: entries.length, completed: entries.length + 1 },
                tokens: { input: 1000, output: 1, reasoning: 5, cache: { read: 0, write: 0 } },
                content: [
                    reasoning(id),
                    {
                        type: "text",
                        text: `text ${id}`,
                        providerMetadata: meta(`msg_${id}`, { phase: "commentary" }),
                    },
                    ...content,
                ],
            })
        const native = () =>
            entries.flatMap((entry): any[] => {
                if (entry.type === "user")
                    return [
                        {
                            id: entry.id,
                            role: "user",
                            content: [{ type: "text", text: entry.text }],
                        },
                    ]
                const content: any[] = [],
                    results: any[] = []
                for (const part of entry.content) {
                    if (part.type !== "tool") content.push(part)
                    else {
                        content.push({
                            type: "tool-call",
                            id: part.id,
                            name: part.name,
                            input: {},
                            providerMetadata: meta(`fc_${part.id}`, { custom: false }),
                        })
                        results.push({
                            type: "tool-result",
                            id: part.id,
                            name: part.name,
                            result: { type: "text", value: part.state.content[0].text },
                        })
                    }
                }
                return [
                    { id: entry.id, role: "assistant", content },
                    ...(results.length ? [{ role: "tool", content: results }] : []),
                ]
            })
        const hooks: Record<string, any> = {}
        let compressTool: any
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
                        list: () =>
                            models.map((m) => ({
                                providerID: m.providerID,
                                id: m.id,
                                limit: { context: 1_000_000 },
                            })),
                        provider: {
                            get: (id: string) =>
                                providers[id] && {
                                    provider: { id, package: providers[id] },
                                    models: new Map(),
                                },
                        },
                    }),
                list: async () => ({
                    data: models
                        .filter((m) => m.settled)
                        .map((m) => ({
                            providerID: m.providerID,
                            id: m.id,
                            package: m.settled,
                            limit: { context: 1_000_000 },
                        })),
                }),
            },
            tool: {
                transform: async (callback: any) =>
                    callback({ add: (v: any) => (compressTool = v) }),
            },
            rpc: { register: async () => {} },
        } as any)
        const capture = async () => {
            const event: any = {
                sessionID: session.id,
                agent: "build",
                model: ref,
                system: [{ text: "Fixed system" }],
                tools: { compress: {} },
                messages: native(),
            }
            await hooks.context(event)
            return JSON.stringify(event.messages)
        }
        try {
            const read = (id: string) => ({
                type: "tool",
                id,
                name: "read",
                state: { status: "completed", input: {}, content: [{ type: "text", text: "ok" }] },
            })
            user("u1")
            assistant("a1", [read("call_a1")])
            user("u2")
            assistant("a2")
            user("u3")
            assistant("a3")
            const before = await capture()
            assert.equal(before.includes("enc_a1"), true, `${label}: no block, all kept`)
            const result = await compressTool.execute(
                {
                    topic: "Closed",
                    content: [
                        {
                            startId: formatMessageRef(3, "compact"),
                            endId: formatMessageRef(4, "compact"),
                            summary: "Outcome and evidence. ".repeat(20),
                        },
                    ],
                },
                {
                    id: "call1",
                    sessionID: session.id,
                    messageID: "origin-call1",
                    agent: "build",
                    progress: async () => {},
                },
            )
            assistant("origin-call1", [
                {
                    type: "tool",
                    id: "call1",
                    name: "compress",
                    state: {
                        status: "completed",
                        input: {},
                        content: [{ type: "text", text: result.content }],
                    },
                },
            ])
            const after = await capture()
            const openai = model.strip
            assert.equal(after.includes("enc_a2"), false, "a2 is inside the block")
            assert.equal(after.includes("enc_a1"), !openai, `${label}: a1 before the boundary`)
            assert.equal(after.includes("enc_a3"), true, `${label}: current turn kept`)
            // Provider item IDs go with the reasoning; phase, custom and the call/result pair stay.
            const sent = JSON.parse(after)
            const a1 = sent.findIndex((m: any) => m.id === "a1")
            const [text, call] = sent[a1].content.filter((p: any) => p.type !== "reasoning")
            assert.deepEqual(
                text.providerMetadata.openai,
                openai ? { phase: "commentary" } : { itemId: "msg_a1", phase: "commentary" },
            )
            assert.deepEqual(
                [call.type, call.id, call.providerMetadata.openai],
                [
                    "tool-call",
                    "call_a1",
                    openai ? { custom: false } : { itemId: "fc_call_a1", custom: false },
                ],
            )
            assert.deepEqual([sent[a1 + 1].role, sent[a1 + 1].content[0].id], ["tool", "call_a1"])
            assert.equal(after.includes("msg_a3"), true, "current-turn item IDs kept")
            // Evidence only: hand the sent view to the offline Responses lowering probe.
            if (process.env.KCP_WIRE_OUT)
                await fs.writeFile(
                    `${process.env.KCP_WIRE_OUT}.${model.providerID}-${model.id}.json`,
                    after,
                )
            user("u4")
            assistant("a4")
            const later = await capture()
            assert.equal(later.includes("enc_a3"), true, "a new turn alone changes nothing")
        } catch (error) {
            failures.push(error instanceof Error ? error.message : String(error))
        } finally {
            await stop?.()
        }
    }
    assert.deepEqual(failures, [])
})
