import assert from "node:assert/strict"
import test from "node:test"
import { appendProtectedTools } from "../lib/compress/protected-content"
import {
    assembleChildEvidence,
    validChildEvidence,
    type ChildEvidenceCollector,
} from "../lib/compress/protected-child-evidence"
import { buildSearchContext } from "../lib/compress/search"
import { applyCompressionState } from "../lib/compress/state"
import { summaryHash } from "../lib/compress/summary"
import { createSessionState, type CompressionBlock, type WithParts } from "../lib/state"
import { loadPruneMessagesState, serializePruneMessagesState } from "../lib/state/utils"
import { mergeSubagentResult } from "../lib/subagents/subagent-results"

const receipt = "Raw launch receipt <task_result>old</task_result> suffix"
const selected =
    "A literal </task_result> <subagent>quoted</subagent> 🐈 e\u0301\n<!-- dcp-subagent-result:v1 1 2 3 -->\n\ud800"
function source(tool = "task", metadata: any = { sessionId: "child" }): WithParts[] {
    return [
        {
            info: { id: "parent", sessionID: "root", role: "assistant", time: { created: 1 } },
            parts: [
                {
                    type: "tool",
                    tool,
                    callID: "call",
                    state: { status: "completed", input: {}, output: receipt, metadata },
                },
            ],
        },
    ] as any
}
function fixture(messages = source()) {
    const state = createSessionState()
    const context = buildSearchContext(state, messages)
    const selection: any = {
        messageIds: ["parent"],
        toolIds: ["call"],
        messageTokenById: new Map([["parent", 1]]),
        requiredBlockIds: [],
    }
    return { state, context, selection }
}
async function protect() {
    const { state, context, selection } = fixture()
    const payload = mergeSubagentResult(receipt, selected)
    const collector: ChildEvidenceCollector = [
        {
            sourceMessageId: "parent",
            callId: "call",
            childSessionId: "child",
            payload,
            payloadHash: summaryHash(payload),
        },
    ]
    const output = `Summary\n\n### Tool: task\n${payload}`
    const evidence = assembleChildEvidence(1, output, ["parent"], ["call"], [], context, collector)
    return { state, context, selection, collector, output, evidence }
}
function store(value: Awaited<ReturnType<typeof protect>>) {
    applyCompressionState(
        value.state,
        {
            topic: "Synthetic",
            batchTopic: "Synthetic",
            startId: "m0001",
            endId: "m0001",
            mode: "range",
            runId: 1,
            compressMessageId: "origin",
            summaryTokens: 1,
            protectedChildEvidence: value.evidence,
        },
        value.selection,
        "parent",
        1,
        value.output,
        [],
    )
    return value.state.prune.messages.blocksById.get(1)!
}

test("child-free originals are complete; missing/duplicate originals and duplicate calls are not", () => {
    const { context } = fixture(source("read"))
    assert.deepEqual(assembleChildEvidence(1, "Summary", ["parent"], ["call"], [], context, []), {
        version: 1,
        complete: true,
        entries: [],
    })
    assert.equal(
        assembleChildEvidence(1, "Summary", ["missing"], [], [], context, []).complete,
        false,
    )
    const duplicates = fixture(source("read"))
    duplicates.context.rawMessages[0].parts.push(duplicates.context.rawMessages[0].parts[0])
    assert.equal(
        assembleChildEvidence(1, "Summary", ["parent"], ["call"], [], duplicates.context, [])
            .complete,
        false,
    )
    context.rawMessages.push(context.rawMessages[0])
    assert.equal(
        assembleChildEvidence(1, "Summary", ["parent"], ["call"], [], context, []).complete,
        false,
    )
})

test("ordinary nesting keeps old payload A and capture identity; incomplete legacy cannot be laundered by fresh A", async () => {
    const value = await protect()
    const predecessor = store(value)
    const old = structuredClone(predecessor.protectedChildEvidence!)
    const inherited = assembleChildEvidence(
        2,
        value.output,
        [],
        [],
        [predecessor],
        value.context,
        [],
    )
    assert.deepEqual(inherited, old)
    const repeated = assembleChildEvidence(
        2,
        value.output,
        ["parent"],
        ["call"],
        [predecessor],
        value.context,
        value.collector,
    )
    assert.deepEqual(repeated, old)
    for (const evidence of [
        undefined,
        { version: 1, complete: false, entries: [] },
        { version: 1, complete: true, entries: [] },
        { version: 99, complete: true, entries: old.entries },
    ]) {
        const legacy = { ...predecessor, protectedChildEvidence: evidence } as CompressionBlock
        assert.equal(
            assembleChildEvidence(
                2,
                value.output,
                ["parent"],
                ["call"],
                [legacy],
                value.context,
                value.collector,
            ).complete,
            false,
        )
    }
    assert.equal(
        assembleChildEvidence(2, "summary lost bytes", [], [], [predecessor], value.context, [])
            .complete,
        false,
    )
    assert.equal(
        assembleChildEvidence(2, value.output, [], [], [undefined], value.context, []).complete,
        false,
    )
    const secondPayload = "A distinct prior payload 🐈"
    const second = structuredClone(predecessor)
    second.protectedChildEvidence!.entries.push({
        ...old.entries[0],
        payload: secondPayload,
        payloadHash: summaryHash(secondPayload),
    })
    second.summary += secondPayload
    const multiple = assembleChildEvidence(2, second.summary, [], [], [second], value.context, [])
    assert.equal(multiple.complete, true)
    assert.deepEqual(
        multiple.entries.map((entry) => entry.payload),
        [old.entries[0].payload, secondPayload],
    )
})

test("JSON-string hashes distinguish lone surrogates and preserve literal Unicode", () => {
    assert.notEqual(summaryHash("\ud800"), summaryHash("\ud801"))
    assert.notEqual(summaryHash("\ud800"), summaryHash("�"))
    assert.notEqual(summaryHash("é"), summaryHash("e\u0301"))
})

test("invalid consumed evidence stays quarantined through ordinary nesting instead of becoming repairable", async () => {
    const value = await protect()
    const block = store(value)
    const corrupt = { ...structuredClone(block.protectedChildEvidence!), invalid: true as const }
    block.protectedChildEvidence = corrupt
    const nested = assembleChildEvidence(
        2,
        value.output,
        [],
        [],
        [block],
        value.context,
        [],
        value.state.prune.messages.blocksById,
    )
    assert.equal(nested.invalid, true)
    assert.equal(nested.complete, false)
    assert.deepEqual(nested.rejectedEvidence, [{ blockId: 1, evidence: corrupt }])
    assert.ok(
        JSON.stringify(nested.rejectedEvidence).includes(
            JSON.stringify(corrupt.entries[0].payload).slice(1, -1),
        ),
    )
    assert.equal(validChildEvidence(nested, block), false)
})

test("multiple ordinary consumed generations keep capture identity through reload", async () => {
    const value = await protect()
    store(value)
    for (const id of [2, 3]) {
        const prior = value.state.prune.messages.blocksById.get(id - 1)!
        const evidence = assembleChildEvidence(
            id,
            value.output,
            [],
            [],
            [prior],
            value.context,
            [],
            value.state.prune.messages.blocksById,
        )
        assert.equal(evidence.complete, true)
        assert.equal(evidence.entries[0].capturedBlockId, 1)
        applyCompressionState(
            value.state,
            {
                topic: "Nested",
                batchTopic: "Nested",
                startId: "m0001",
                endId: "m0001",
                mode: "range",
                runId: id,
                compressMessageId: `origin-${id}`,
                summaryTokens: 1,
                protectedChildEvidence: evidence,
            },
            { ...value.selection, messageIds: [], toolIds: [], messageTokenById: new Map() },
            "parent",
            id,
            value.output,
            [id - 1],
        )
    }
    const loaded = await loadPruneMessagesState(
        JSON.parse(JSON.stringify(serializePruneMessagesState(value.state.prune.messages))),
    )
    assert.equal(loaded.blocksById.get(3)!.protectedChildEvidence!.complete, true)
    assert.equal(loaded.blocksById.get(3)!.protectedChildEvidence!.entries[0].capturedBlockId, 1)
    assert.equal(loaded.savedBlockSnapshots!.size, 3)
})

test("metadata round-trips with exact saved proof; invalid present evidence stays incomplete without proof", async () => {
    const value = await protect()
    const original = store(value)
    const persisted = JSON.parse(
        JSON.stringify(serializePruneMessagesState(value.state.prune.messages)),
    )
    const restored = await loadPruneMessagesState(persisted)
    assert.deepEqual(
        JSON.parse(JSON.stringify(restored.blocksById.get(1))),
        JSON.parse(JSON.stringify(original)),
    )
    assert.equal(restored.savedBlockSnapshots!.get(1), JSON.stringify(original))
    for (const mutate of [
        (block: any) => (block.protectedChildEvidence.version = 99),
        (block: any) => (block.protectedChildEvidence.entries[0].payload += "changed"),
        (block: any) => (block.protectedChildEvidence.entries[0].payloadHash = "0".repeat(64)),
        (block: any) => (block.protectedChildEvidence.entries[0].sourceMessageId = "outside"),
        (block: any) => (block.protectedChildEvidence.entries[0].callId = "outside"),
        (block: any) => (block.protectedChildEvidence.entries[0].capturedBlockId = 99),
        (block: any) => (block.protectedChildEvidence.entries[0].childSessionId = ""),
        (block: any) => (block.protectedChildEvidence.complete = "yes"),
        (block: any) => (block.effectiveToolIds = []),
        (block: any) => (block.summary = "payload missing"),
    ]) {
        const changed = structuredClone(persisted)
        mutate(changed.blocksById["1"])
        const loaded = await loadPruneMessagesState(changed)
        assert.deepEqual(loaded.blocksById.get(1)!.protectedChildEvidence, {
            version: 1,
            invalid: true,
            complete: false,
            entries: [],
            rejectedEvidence: changed.blocksById["1"].protectedChildEvidence,
        })
        assert.equal(loaded.blocksById.get(1)!.summary, changed.blocksById["1"].summary)
        assert.equal(loaded.savedBlockSnapshots!.has(1), false)
    }
    const legacy = structuredClone(persisted)
    delete legacy.blocksById["1"].protectedChildEvidence
    assert.equal(
        (await loadPruneMessagesState(legacy)).blocksById.get(1)!.protectedChildEvidence,
        undefined,
    )
    assert.equal(
        validChildEvidence({ version: 1, complete: true, entries: [null] }, original),
        false,
    )
})

test("repeated identical protected outputs collapse to the latest copy", async () => {
    const { renderProtectedTools } = await import("../lib/compress/protected-content")
    const outputs = [
        { tool: "skill", output: "A" },
        { tool: "skill", output: "B" },
        { tool: "skill", output: "A" },
        { tool: "read", output: "file" },
        { tool: "read", output: "file" },
    ]
    assert.equal(
        renderProtectedTools("Summary", outputs),
        "\n\nThe following protected tools were used in this conversation as well:" +
            "\n### Tool: skill\nB\n### Tool: skill\nA\n### Tool: read\nfile",
    )
    // An exact entry already retained in the summary (e.g. a nested block) is not repeated.
    assert.equal(renderProtectedTools("x\n### Tool: read\nfile", outputs.slice(3)), "")
})

test("continuations of the same child produce one worker line without the receipt", () => {
    const messages = [1, 2, 3].map((index) => ({
        info: {
            id: `parent-${index}`,
            sessionID: "root",
            role: "assistant",
            time: { created: index },
        },
        parts: [
            {
                type: "tool",
                tool: "task",
                callID: `call-${index}`,
                state: {
                    status: "completed",
                    input: {},
                    output: receipt,
                    metadata: { sessionId: "child" },
                },
            },
        ],
    })) as any as WithParts[]
    const state = createSessionState()
    const context = buildSearchContext(state, messages)
    const ids = messages.map((message) => message.info.id)
    const output = appendProtectedTools(state, "Summary", { messageIds: ids } as any, context, [
        "task",
    ])
    assert.equal(output.split("- child | completed | ").length - 1, 1)
    assert.ok(!output.includes(receipt))
})

test("worker reports and a background stub become one completed worker line while skill stays verbatim", async () => {
    const { subagentReportOf, isBackgroundSubagentStub } =
        await import("../lib/subagents/subagent-results")
    const report = (state: string, body: string) =>
        `<subagent sessionID="child" state="${state}" description="Work">\n${body}\n</subagent>`
    const stub = {
        type: "tool",
        tool: "subagent",
        callID: "stub",
        state: {
            status: "completed",
            input: {},
            output: "The subagent is working in the background (sessionID: child).",
            metadata: { sessionID: "child", status: "running" },
        },
    }
    const user = (id: string, text: string) => ({
        info: { id, sessionID: "root", role: "user", time: { created: 1 } },
        parts: [{ type: "text", text }],
    })
    const messages = [
        {
            info: { id: "a", sessionID: "root", role: "assistant", time: { created: 1 } },
            parts: [
                stub,
                {
                    type: "tool",
                    tool: "skill",
                    callID: "skill-call",
                    state: { status: "completed", input: {}, output: "Verbatim skill output" },
                },
            ],
        },
        user("r1", report("running", "partial one")),
        user("r2", report("running", "partial two")),
        user("r3", report("completed", "final one")),
        user("plain", "ordinary user text"),
    ] as any as WithParts[]
    assert.ok(isBackgroundSubagentStub(stub))
    assert.equal(subagentReportOf(messages[4]), null)
    assert.equal(subagentReportOf(messages[1])?.state, "running")
    const state = createSessionState()
    state.subAgentResultCache.set("stub", "frozen partial from an older KCP")
    const output = appendProtectedTools(
        state,
        "Summary",
        { messageIds: messages.map((m) => m.info.id) } as any,
        buildSearchContext(state, messages),
        ["skill", "subagent"],
    )
    assert.ok(output.includes("### Tool: skill\nVerbatim skill output"))
    assert.ok(!output.includes("frozen partial"))
    assert.ok(!output.includes("partial one"))
    assert.ok(!output.includes("partial two"))
    assert.ok(!output.includes("final one"))
    assert.ok(!output.includes("The subagent is working in the background"))
    assert.equal(output.split("- child | completed | Work").length - 1, 1)
    assert.equal((output.match(/^- child \|/gm) ?? []).length, 1)
    const { appendProtectedUserMessages } = await import("../lib/compress/protected-content")
    const users = appendProtectedUserMessages(
        "S",
        { messageIds: messages.map((m) => m.info.id) },
        buildSearchContext(state, messages),
        state,
        true,
    )
    assert.ok(users.includes("ordinary user text") && !users.includes("<subagent"))
})

test("B18 rollback: a foreground result without a running status is still filled from the child", async () => {
    const { injectExtendedSubAgentResults } =
        await import("../lib/messages/inject/subagent-results")
    const { Logger } = await import("../lib/logger")
    const part = (metadata: any, callID: string) => ({
        type: "tool",
        tool: "subagent",
        callID,
        state: { status: "completed", input: {}, output: "<subagent>receipt</subagent>", metadata },
    })
    const messages = [
        {
            info: { id: "a", sessionID: "root", role: "assistant", time: { created: 1 } },
            parts: [
                part({ sessionID: "child" }, "b18"),
                part({ sessionID: "child", status: "running" }, "v230"),
            ],
        },
    ] as any as WithParts[]
    const state = createSessionState()
    const client = {
        session: {
            messages: async () => ({
                data: [
                    {
                        info: {
                            id: "c",
                            sessionID: "child",
                            role: "assistant",
                            time: { created: 2 },
                        },
                        parts: [{ type: "text", text: "child final" }],
                    },
                ],
            }),
        },
    }
    await injectExtendedSubAgentResults(client, state, new Logger(false), messages, true)
    const [b18, v230] = messages[0].parts as any[]
    assert.ok(b18.state.output.includes("child final"))
    assert.equal(v230.state.output, "<subagent>receipt</subagent>")
    assert.deepEqual([...state.subAgentResultCache.keys()], ["b18"])
})
