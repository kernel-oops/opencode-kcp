import assert from "node:assert/strict"
import test from "node:test"
import fs from "node:fs/promises"
import { join, resolve } from "node:path"
import type { WithParts } from "../lib/state"

const root = await fs.mkdtemp(resolve(".impl-private/gap-"))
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
// Imported only now: persistence fixes its storage directory from XDG_DATA_HOME at load time.
const { formatMessageRef } = await import("../lib/message-ids")
const { uncoveredStretches } = await import("../lib/messages/inject/inject")
const { createSessionState } = await import("../lib/state")
const plugin = process.env.DCP_PACKAGE_ENTRY
    ? (await import(process.env.DCP_PACKAGE_ENTRY)).default
    : await import("../lib/v2/index")

const ref = (index: number) => formatMessageRef(index, "compact")
// Wording-independent: the probes must also run against earlier builds.
const LISTED = /Largest uncovered stretches: ([^\\]*)\.\\n/
const STRETCHES =
    /Largest uncovered stretches: ([^\\]*)\.\\nIf compression is warranted, prefer ordinary ranges of finished work\. Use these candidates only if their tags are still visible; keep active evidence and do not repeat the reminder in your reply\./

async function harness(name: string, provider = "anthropic", key = name) {
    const directory = join(root, name)
    await fs.mkdir(join(directory, ".opencode"), { recursive: true })
    await fs.writeFile(
        join(directory, ".opencode/dcp.jsonc"),
        JSON.stringify({
            autoUpdate: false,
            pruneNotification: "off",
            commands: { enabled: false },
            compress: {
                mode: "range",
                permission: "allow",
                nudgeForce: "soft",
                minContextLimit: 70_000,
                maxContextLimit: 80_000,
                summaryBuffer: false,
                nudgeFrequency: 1,
                iterationNudgeThreshold: 100,
                protectUserMessages: false,
                protectTags: false,
            },
            strategies: { deduplication: { enabled: false }, purgeErrors: { enabled: false } },
        }),
    )
    const model = { providerID: "fixture", id: "fixture" }
    const other = { providerID: "fixture", id: "other" }
    const session = { id: `gap-${key}`, agent: "build", model, permissions: [] }
    const entries: any[] = []
    // Monotonic like real timestamps, also over entries copied in after a restart.
    let clock = 0
    const tick = () =>
        (clock = Math.max(clock, ...entries.map((e) => e.time.completed ?? e.time.created)) + 1)
    const hooks: Record<string, any> = {}
    let compress: any
    const pkg = `@opencode/ai/providers/${provider}`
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
                        [model, other].map((m) => ({ ...m, limit: { context: 1_000_000 } })),
                }),
            list: async () => ({ data: [model, other].map((m) => ({ ...m, package: pkg })) }),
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
    const user = (id: string, text = "Go on") =>
        entries.push({ id, type: "user", text, time: { created: tick() } })
    const assistant = (id: string, tokens: number, text: string, reasoning = 0, signed = true) =>
        entries.push({
            id,
            type: "assistant",
            agent: "build",
            model,
            time: { created: tick(), completed: tick() },
            tokens: { input: tokens - 1, output: 1, reasoning, cache: { read: 0, write: 0 } },
            content: [
                { type: "reasoning", text: "Opaque", signed },
                { type: "text", text },
            ],
        })
    // Core's shapes: a checkpoint is a user-role notice; signed reasoning carries its ciphertext
    // in the provider's metadata (open-responses.ts lowerReasoning), unsigned has none.
    const native = () =>
        entries.map((entry) =>
            entry.type === "compaction"
                ? {
                      id: entry.id,
                      role: "user",
                      content: [
                          { type: "text", text: `<conversation-checkpoint>\n${entry.summary}` },
                      ],
                  }
                : entry.type === "user"
                  ? { id: entry.id, role: "user", content: [{ type: "text", text: entry.text }] }
                  : {
                        id: entry.id,
                        role: "assistant",
                        content: entry.content.map(({ signed, ...part }: any) =>
                            part.type === "reasoning" && signed
                                ? {
                                      ...part,
                                      providerMetadata: {
                                          [model.providerID]: { reasoningEncryptedContent: "sig" },
                                      },
                                  }
                                : part,
                        ),
                    },
        )
    // A completed core checkpoint: history restarts at it, keeping only the named entries.
    const checkpoint = (keep: string[]) =>
        entries.splice(
            0,
            entries.length,
            {
                id: "cp",
                type: "compaction",
                status: "completed",
                summary: "Checkpoint summary",
                metadata: { recent: "" },
                time: { created: tick() },
            },
            ...entries.filter((entry) => keep.includes(entry.id)),
        )
    async function capture(request = model) {
        const event: any = {
            sessionID: session.id,
            agent: "build",
            model: request,
            system: [{ text: "Fixed system" }],
            tools: { compress: {} },
            messages: native(),
        }
        await hooks.context(event)
        return event.messages as any[]
    }
    async function execute(id: string, input: any) {
        const result = await compress.execute(input, {
            id,
            sessionID: session.id,
            messageID: `origin-${id}`,
            agent: "build",
            progress: async () => {},
        })
        entries.push({
            id: `origin-${id}`,
            type: "assistant",
            agent: "build",
            model,
            time: { created: tick(), completed: tick() },
            tokens: { input: 1_000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
            content: [
                {
                    type: "tool",
                    id,
                    name: "compress",
                    state: {
                        status: "completed",
                        input,
                        content: [{ type: "text", text: result.content }],
                    },
                },
            ],
        })
        return result
    }
    return { user, assistant, capture, execute, stop, entries, checkpoint, other }
}

const anchored = (messages: any[], id: string) =>
    JSON.stringify(messages.find((message) => message.id === id))
const summary = "Closed work: outcome and durable evidence retained. ".repeat(10)

// u1, old-gap (~25k tokens), then a block over u2..mid, then the current turn with a large tail.
async function session(name: string, gapChars: number) {
    const h = await harness(name)
    h.user("u1", "Investigate")
    h.assistant("old-gap", 1_000, "Old closed evidence. ".repeat(gapChars / 21))
    h.user("u2", "Next")
    h.assistant("mid", 1_000, "Middle work")
    await h.capture()
    await h.execute("first", {
        topic: "Middle",
        content: [{ startId: ref(3), endId: ref(4), summary }],
    })
    h.user("u3", "Carry on")
    h.assistant("tail", 90_000, "Current working tail. ".repeat(8_000))
    return { ...h, first: await h.capture() }
}

test("an old uncovered gap is named on the nudge; stable across renders; compress accepts it", async () => {
    const s = await session("gap", 100_000)
    try {
        const text = anchored(s.first, "tail")
        assert.match(text, /MAX COMPRESS THRESHOLD EXCEEDED/)
        const match = text.match(STRETCHES)
        assert.ok(match, "stretch list present")
        // Only the old gap qualifies: the block, the compress call and the current turn do not.
        assert.match(match[1], /^@1@–@2@ \(~2[45],\d{3} tokens, 2 messages\)$/)
        // Directly below the frozen status line.
        assert.match(text, /Context status at this reminder:[^\\]*\\nLargest uncovered stretches/)

        // Later renders keep the anchor's bytes, even after a new turn turns the old tail into
        // the largest stretch (a re-rendered list would now name it).
        s.assistant("later", 91_000, "More work. ".repeat(20_000))
        const second = await s.capture()
        assert.equal(anchored(second, "tail"), text)
        assert.deepEqual(second.slice(0, s.first.length), s.first)
        s.user("u4", "Next turn")
        s.assistant("later2", 92_000, "Even more work. ".repeat(20_000))
        const third = await s.capture()
        assert.equal(anchored(third, "tail"), text)
        assert.deepEqual(third.slice(0, s.first.length), s.first)
        assert.match(anchored(third, "later2"), /Largest uncovered stretches: @\d+@–@\d+@ \(~9\d,/)

        // The named tags are valid compress boundaries.
        const [, start, end] = match[1].match(/^(@\d+@)–(@\d+@)/)!
        const result = await s.execute("gap", {
            topic: "Old gap",
            content: [{ startId: start, endId: end, summary }],
        })
        assert.doesNotMatch(String(result.content), /error|invalid|not available/i)
        const after = await s.capture()
        assert.ok(!after.some((message) => message.id === "old-gap"), "gap covered")
    } finally {
        s.stop?.()
    }
})

test("no qualifying gap leaves the nudge unchanged", async () => {
    const s = await session("nogap", 2_000)
    try {
        const text = anchored(s.first, "tail")
        assert.match(text, /MAX COMPRESS THRESHOLD EXCEEDED/)
        assert.doesNotMatch(text, /uncovered/)
        // The status line is followed directly by the nudge body, as before.
        assert.match(text, /Context status at this reminder:[^\\]*no fresh session is needed\.\\n/)
    } finally {
        s.stop?.()
    }
})

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test("an anchor sent without a list never gains one, also after a restart with persisted state", async () => {
    const s = await session("nolist-restart", 2_000)
    let h: Awaited<ReturnType<typeof harness>> | undefined
    try {
        const text = anchored(s.first, "tail")
        assert.doesNotMatch(text, /uncovered/)
        // A new turn makes the old tail a qualifying stretch; the sent anchor keeps its bytes.
        s.user("u4", "Next turn")
        s.assistant("later2", 92_000, "Even more work. ".repeat(20_000))
        const second = await s.capture()
        assert.equal(anchored(second, "tail"), text)
        assert.deepEqual(second.slice(0, s.first.length), s.first)
        assert.match(anchored(second, "later2"), STRETCHES)
        s.stop?.()
        await sleep(200)
        // A fresh plugin instance on the same session and persisted state renders identically.
        h = await harness("nolist-restart-2", "anthropic", "nolist-restart")
        h.entries.push(...structuredClone(s.entries))
        // shortcut: compares lists, not whole messages: a restart re-derives turn anchors
        // (collectTurnNudgeAnchors), which already adds a turn nudge to "tail" without this change.
        const third = await h.capture()
        assert.doesNotMatch(anchored(third, "tail"), /uncovered/)
        assert.equal(anchored(third, "later2"), anchored(second, "later2"))
        const before = second.findIndex((message) => message.id === "tail")
        assert.deepEqual(third.slice(0, before), second.slice(0, before))
    } finally {
        s.stop?.()
        h?.stop?.()
    }
})

test("a list-bearing anchor renders the same bytes warm and after a restart (list once)", async () => {
    const s = await session("list-restart", 100_000)
    let h: Awaited<ReturnType<typeof harness>> | undefined
    try {
        // A later turn after the anchor: a restart re-derives a turn anchor on "tail".
        s.user("u4", "Next turn")
        s.assistant("later2", 1_000, "Small")
        const warm = anchored(await s.capture(), "tail")
        assert.equal(warm.match(/Largest uncovered stretches/g)?.length, 1)
        s.stop?.()
        await sleep(200)
        h = await harness("list-restart-2", "anthropic", "list-restart")
        h.entries.push(...structuredClone(s.entries))
        const reopened = anchored(await h.capture(), "tail")
        assert.equal(reopened.match(/Largest uncovered stretches/g)?.length, 1, "list count")
        assert.equal(reopened, warm)
    } finally {
        s.stop?.()
        h?.stop?.()
    }
})

test("a KCP summary is not a turn boundary: an assistant-only tail after a checkpoint names nothing", async () => {
    const h = await harness("cp-summary")
    try {
        h.checkpoint([])
        h.assistant("work", 1_000, "Current turn work. ".repeat(18_000)) // ~85k tokens
        h.assistant("a1", 1_000, "Small")
        h.assistant("a2", 1_000, "Small")
        await h.capture()
        await h.execute("first", {
            topic: "Small",
            content: [{ startId: ref(2), endId: ref(3), summary }],
        })
        h.assistant("tail", 90_000, "Current working tail. ".repeat(8_000))
        const out = await h.capture()
        const text = anchored(out, "tail")
        assert.match(text, /MAX COMPRESS THRESHOLD EXCEEDED/)
        assert.doesNotMatch(text, /uncovered/)
    } finally {
        h.stop?.()
    }
})

test("a checkpoint drops a sent list whose tags are gone, in memory and after a restart", async () => {
    for (const restart of [false, true]) {
        const s = await session(`cp-anchor-${restart}`, 100_000)
        let h: Awaited<ReturnType<typeof harness>> | undefined
        try {
            assert.match(anchored(s.first, "tail"), LISTED)
            let capture = s.capture
            if (restart) {
                s.stop?.()
                await sleep(200)
                h = await harness(`cp-anchor-${restart}-2`, "anthropic", `cp-anchor-${restart}`)
                h.entries.push(...structuredClone(s.entries))
                h.checkpoint(["tail"])
                capture = h.capture
            } else s.checkpoint(["tail"])
            // The old gap, the block's origin and the last user are gone; the anchor survives.
            const after = await capture()
            assert.ok(after.some((message) => message.id === "tail"))
            assert.doesNotMatch(anchored(after, "tail"), /uncovered/, `restart=${restart}`)
        } finally {
            s.stop?.()
            h?.stop?.()
        }
    }
})

test("carried reasoning counts only when replayed: OpenAI Responses, same model, signed", async () => {
    const results: Record<string, string> = {}
    for (const [name, provider, signed, switched] of [
        ["openai", "openai", true, false],
        ["unsigned", "openai", false, false],
        ["chat", "openai/chat", true, false],
        ["switched", "openai", true, true],
        ["anthropic", "anthropic", true, false],
    ] as const) {
        const h = await harness(`reasoning-${name}`, provider)
        const request = switched ? h.other : undefined
        try {
            h.user("u1", "Investigate")
            h.assistant("a1", 1_000, "Small", 40_000, signed) // before the block's turn: stripped
            h.user("u2", "Next")
            h.assistant("mid", 1_000, "Middle work")
            await h.capture(request)
            await h.execute("first", {
                topic: "Middle",
                content: [{ startId: ref(3), endId: ref(4), summary }],
            })
            h.user("u3", "Carry on")
            h.assistant("g1", 1_000, "Small", 30_000, signed) // after the block: still replayed
            h.user("u4", "Again")
            h.assistant("tail", 90_000, "Current working tail. ".repeat(8_000))
            const text = anchored(await h.capture(request), "tail")
            assert.match(text, /MAX COMPRESS THRESHOLD EXCEEDED/, name)
            results[name] = text.match(LISTED)?.[1] ?? ""
        } finally {
            h.stop?.()
        }
    }
    assert.match(results.openai, /^@\d+@–@\d+@ \(~30,\d{3} tokens, \d messages\)$/)
    assert.deepEqual(
        { ...results, openai: "" },
        { openai: "", unsigned: "", chat: "", switched: "", anthropic: "" },
    )
})

test("the turn boundary must be a native user message present in the view", () => {
    const state = createSessionState("compact")
    const messages = ["a1", "a2"].map((id, index) => {
        state.messageIds.byRawId.set(id, ref(index + 1))
        return {
            info: { id, sessionID: "s", role: "assistant", time: { created: index } },
            parts: [{ type: "text", text: "Large raw work. ".repeat(20_000) }],
        }
    }) as unknown as WithParts[]
    assert.equal(uncoveredStretches(state, messages, 200_000, undefined), "")
    assert.equal(uncoveredStretches(state, messages, 200_000, "gone"), "")
    // With the turn's user message in view the same work before it is named.
    state.messageIds.byRawId.set("u", ref(3))
    const withTurn = [
        ...messages,
        {
            info: { id: "u", sessionID: "s", role: "user", time: { created: 9 } },
            parts: [{ type: "text", text: "Next" }],
        },
    ] as unknown as WithParts[]
    assert.match(
        uncoveredStretches(state, withTurn, 200_000, "u"),
        /^Largest uncovered stretches: @1@–@2@ \(~160,000 tokens, 2 messages\)\./,
    )
})
