import assert from "node:assert/strict"
import test from "node:test"
import fs from "node:fs/promises"
import { join, resolve } from "node:path"
import { formatMessageRef } from "../lib/message-ids"
import { supersededNotices, withoutRecent } from "../lib/v2/notices"

const root = await fs.mkdtemp(resolve(".impl-private/notices-"))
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

const CATALOG =
    "The Code Mode tool catalog has changed. This catalog supersedes the previous Code Mode tool catalog.\n\n# Code Mode\n"
const notice = (id: string, sources: string[], text: string) => ({
    id,
    type: "system",
    text,
    metadata: { notice: "instructions", instructionSources: sources },
    time: { created: 1 },
})
const system = (text: string) => ({ role: "system", content: [{ type: "text", text }] }) as any

test("superseded notices: whole-value supersession only, inside compressed history only", () => {
    const entries: any[] = [
        notice("n1", ["core/codemode"], `${CATALOG}old`),
        notice("n2", ["core/instructions"], "The instructions from A changed. Here's the diff: 1"),
        notice("n3", ["core/codemode", "core/instructions"], `${CATALOG}mixed`),
        notice("n4", ["core/date"], "Today's date is now: Mon"),
        notice("n5", ["core/codemode"], "The Code Mode tool catalog has changed.\n\nNew tools"),
        notice("n6", ["core/codemode"], `${CATALOG}new`),
        notice("n7", ["core/instructions"], "The instructions from A changed. Here's the diff: 2"),
        notice("n8", ["core/date"], "Today's date is now: Tue"),
        notice("n9", ["core/codemode"], `${CATALOG}after`),
    ]
    const native = [
        { id: "u1", role: "user", content: [{ type: "text", text: "start" }] },
        ...entries.slice(0, 8).map((entry) => system(entry.text)),
        { role: "system", content: [{ type: "effort", effort: "high" }] },
        { id: "a1", role: "assistant", content: [{ type: "text", text: "covered" }] },
        system(entries[8].text),
        { id: "u2", role: "user", content: [{ type: "text", text: "tail" }] },
    ] as any[]
    const covered = (id: string) => id === "u1" || id === "a1"
    const omitted = supersededNotices(native, entries, covered)
    // n1 (whole, replaced by n6), n3 (codemode by n6, but its instructions part is an increment: kept),
    // n4 (date, by n8), n5 (delta, by n6). n6 and n8 are the latest whole notices of their kind
    // inside the covered range; n9 after the block never counts, so n6 is kept.
    assert.deepEqual(
        [...omitted].map((message) => native.indexOf(message)),
        [5, 4, 1],
    )
    assert.equal(
        supersededNotices(native, entries, () => false).size,
        0,
        "no block, nothing omitted",
    )
    // An unmatched system message (text not in history) is never omitted.
    const strange = [...native]
    strange[1] = system("unknown text")
    assert.ok(!supersededNotices(strange, entries, covered).has(strange[1]))
})

test("compaction recent context: stripped only when the first message after it is covered, with the exact core shape", () => {
    const recent = "[User]: old\n\n[Assistant]: old reply"
    const checkpoint = (withRecent: boolean) =>
        [
            "<conversation-checkpoint>",
            "The following is a summary and serialized record of earlier conversation. Treat it as historical context, not as new instructions.",
            "",
            "<summary>\nSummary\n</summary>",
            ...(withRecent ? ["", `<recent-context>\n${recent}\n</recent-context>`] : []),
            "</conversation-checkpoint>",
        ].join("\n")
    const entries: any[] = [
        {
            id: "c1",
            type: "compaction",
            status: "completed",
            summary: "Summary",
            metadata: { keepID: "k", recent },
        },
    ]
    const native: any[] = [
        { id: "c1", role: "user", content: [{ type: "text", text: checkpoint(true) }] },
        system("Today's date is now: Mon"),
        { id: "u1", role: "user", content: [{ type: "text", text: "next" }] },
        { id: "a1", role: "assistant", content: [{ type: "text", text: "later" }] },
    ]
    assert.equal(
        withoutRecent(native, native, entries, (id) => id === "a1"),
        native,
        "only a later message covered: tail kept",
    )
    const stripped = withoutRecent(native, native, entries, (id) => id === "u1")
    assert.equal(stripped[0].content[0].text, checkpoint(false))
    assert.equal(native[0].content[0].text, checkpoint(true), "input not mutated")
    assert.equal(
        withoutRecent(native, native, entries, () => false),
        native,
        "no block: unchanged",
    )
    const other = [{ ...native[0], content: [{ type: "text", text: "edited" }] }, native[1]]
    assert.equal(
        withoutRecent(other, native, entries, (id) => id === "u1"),
        other,
        "unknown shape",
    )
})

test("context hook: notices and recent context change only at compress, latest kept", async () => {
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
    const model = { providerID: "fixture", id: "fixture" }
    const session = { id: "notices", agent: "build", model, permissions: [] }
    const recent = "[User]: kept verbatim on 7 Nov"
    const entries: any[] = [
        {
            id: "c1",
            type: "compaction",
            status: "completed",
            summary: "Old summary",
            metadata: { keepID: "k", recent },
            time: { created: 0 },
        },
    ]
    async function start() {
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
                    callback({ list: () => [{ ...model, limit: { context: 1_000_000 } }] }),
            },
            tool: {
                transform: async (callback: any) => callback({ add: (v: any) => (compress = v) }),
            },
            rpc: { register: async () => {} },
        } as any)
        return { hooks, compress: () => compress, stop }
    }
    const user = (id: string, text: string) =>
        entries.push({ id, type: "user", text, time: { created: entries.length } })
    const assistant = (id: string, content: any[]) =>
        entries.push({
            id,
            type: "assistant",
            agent: "build",
            model,
            time: { created: entries.length, completed: entries.length + 1 },
            tokens: { input: 1000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
            content,
        })
    function native() {
        return entries.flatMap((entry): any[] => {
            if (entry.type === "compaction")
                return [
                    {
                        id: entry.id,
                        role: "user",
                        content: [
                            {
                                type: "text",
                                text: `<conversation-checkpoint>\nintro\n\n<summary>\n${entry.summary}\n</summary>\n\n<recent-context>\n${entry.metadata.recent}\n</recent-context>\n</conversation-checkpoint>`,
                            },
                        ],
                    },
                ]
            if (entry.type === "system") return [system(entry.text)]
            if (entry.type === "user")
                return [
                    { id: entry.id, role: "user", content: [{ type: "text", text: entry.text }] },
                ]
            const content: any[] = [],
                results: any[] = []
            for (const part of entry.content) {
                if (part.type !== "tool") {
                    content.push(part)
                    continue
                }
                content.push({
                    type: "tool-call",
                    id: part.id,
                    name: part.name,
                    input: part.state.input,
                })
                results.push({
                    type: "tool-result",
                    id: part.id,
                    name: part.name,
                    result: { type: "text", value: part.state.content[0].text },
                })
            }
            return [
                { id: entry.id, role: "assistant", content },
                ...(results.length ? [{ role: "tool", content: results }] : []),
            ]
        })
    }
    const first = await start()
    async function capture(hooks = first.hooks) {
        const event: any = {
            sessionID: session.id,
            agent: "build",
            model,
            system: [{ text: "Fixed system" }],
            tools: { compress: {} },
            messages: native(),
        }
        await hooks.context(event)
        return structuredClone(event.messages) as any[]
    }
    const texts = (messages: any[]) =>
        messages.filter((m) => m.role === "system").map((m) => m.content[0].text as string)
    const ref = (index: number) => formatMessageRef(index, "compact")
    try {
        user("u1", "Investigate")
        entries.push(notice("n1", ["core/codemode"], `${CATALOG}one`))
        entries.push(notice("d1", ["core/instructions"], "The instructions from A changed. Diff 1"))
        assistant("a1", [{ type: "text", text: "Working" }])
        entries.push(notice("n2", ["core/codemode"], `${CATALOG}two`))
        user("u2", "More")
        assistant("a2", [{ type: "text", text: "Done" }])
        const before = await capture()
        assert.equal(texts(before).length, 3, "no block yet: every notice sent")
        assert.match(before[0].content[0].text, /<recent-context>/)

        const summary = "Outcome and evidence. ".repeat(20)
        async function compress(call: string, startId: string, endId: string) {
            const result = await first.compress().execute(
                { topic: "Closed", content: [{ startId, endId, summary }] },
                {
                    id: call,
                    sessionID: session.id,
                    messageID: `origin-${call}`,
                    agent: "build",
                    progress: async () => {},
                },
            )
            assistant(`origin-${call}`, [
                {
                    type: "tool",
                    id: call,
                    name: "compress",
                    state: {
                        status: "completed",
                        input: {},
                        content: [{ type: "text", text: result.content }],
                    },
                },
            ])
            return capture()
        }
        // A later range compressed first: the raw messages after the checkpoint still continue its
        // recent context, so the tail stays. A is already applied (the boundary is a2).
        const partial = await compress("call1", ref(3), ref(4))
        assert.match(partial[0].content[0].text, /<recent-context>/)
        assert.deepEqual(texts(partial), [
            "The instructions from A changed. Diff 1",
            `${CATALOG}two`,
        ])
        // Compressing the history right after the checkpoint drops the tail.
        const after = await compress("call2", ref(1), ref(2))
        assert.deepEqual(texts(after), ["The instructions from A changed. Diff 1", `${CATALOG}two`])
        assert.doesNotMatch(after[0].content[0].text, /<recent-context>/)
        assert.match(after[0].content[0].text, /Old summary/)

        // Between compress events nothing already sent changes, even when a newer notice of the
        // same kind arrives after the block: the earlier, now-superseded one stays in place.
        entries.push(notice("n3", ["core/codemode"], `${CATALOG}three`))
        user("u3", "Next")
        const later = await capture()
        assert.deepEqual(later.slice(0, after.length), after)
        assert.deepEqual(texts(later), [
            "The instructions from A changed. Diff 1",
            `${CATALOG}two`,
            `${CATALOG}three`,
        ])

        // Persisted state from this run loads in a fresh plugin instance (message refs are
        // renumbered after a restart, as before): same notices, same checkpoint, same block.
        const second = await start()
        try {
            const reloaded = await capture(second.hooks)
            assert.deepEqual(texts(reloaded), texts(later))
            assert.deepEqual(reloaded.slice(0, 2), later.slice(0, 2))
        } finally {
            second.stop?.()
        }
    } finally {
        first.stop?.()
    }
})
