import assert from "node:assert/strict"
import test from "node:test"
import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"
import { injectCompressNudges, newRawTokens } from "../lib/messages/inject/inject"
import { CONTEXT_LIMIT_NUDGE } from "../lib/prompts/context-limit-nudge"
import { buildCompressedBlockGuidance } from "../lib/prompts/extensions/nudge"
import type { RuntimePrompts } from "../lib/prompts/store"
import { createSessionState, type WithParts } from "../lib/state"

const prompts = {
    contextLimitNudge: CONTEXT_LIMIT_NUDGE,
    turnNudge: "",
    iterationNudge: "",
} as RuntimePrompts

function fixture(mode: "range" | "message", format: "xml" | "compact", tokens = 101) {
    const state = createSessionState()
    state.idFormat = format
    state.prune.messages.activeBlockIds.add(7)
    const config = {
        compress: {
            permission: "allow",
            mode,
            minContextLimit: 50,
            maxContextLimit: 100,
            summaryBuffer: false,
            nudgeFrequency: 3,
            iterationNudgeThreshold: 15,
            nudgeForce: "soft",
        },
    } as PluginConfig
    const messages = [
        {
            info: {
                id: "user",
                sessionID: "ses_fixture",
                role: "user",
                model: { providerID: "fixture", modelID: "model" },
                time: { created: 1 },
            },
            parts: [{ type: "text", text: "Current human request" }],
        },
        {
            info: {
                id: "answer",
                sessionID: "ses_fixture",
                role: "assistant",
                time: { created: 2 },
                tokens: {
                    input: tokens - 1,
                    output: 1,
                    reasoning: 0,
                    cache: { read: 0, write: 0 },
                },
            },
            parts: [{ type: "text", text: "Current working answer".padEnd(100, ".") }],
        },
    ] as WithParts[]
    return { state, config, messages }
}

for (const mode of ["range", "message"] as const)
    for (const format of ["xml", "compact"] as const)
        test(`actual max-threshold nudge gives capability-conditional rewrite recovery without changing roles: ${mode}/${format}`, async () => {
            const { state, config, messages } = fixture(mode, format)
            await injectCompressNudges(state, config, new Logger(false), messages, prompts)
            assert.deepEqual(
                messages.map((message) => message.info.role),
                ["user", "assistant"],
            )
            assert.equal(messages[0].parts[0].type, "text")
            assert.equal((messages[0].parts[0] as any).text, "Current human request")
            assert.deepEqual([...state.nudges.contextLimitAnchors], ["answer"])
            const text = (messages[1].parts[0] as any).text
            assert.match(text, /Before further ordinary technical work/)
            assert.match(text, /critical atomic step already in progress/)
            assert.match(text, /Inspect visible ACTIVE SUMMARIES/)
            assert.match(text, /If the actual tool schema offers explicit rewrite/)
            assert.match(text, /rewrite: true/)
            assert.match(text, /both boundaries naming the same eligible active block/)
            assert.match(text, /Drop obsolete\/completed investigation/)
            assert.match(text, /current outcome and a usable evidence pointer/)
            assert.match(
                text,
                /ordinary range compression retains required block placeholders; explicit rewrite contains no placeholders/,
            )
            assert.match(
                text,
                /current authority, holds, budgets, owners, running jobs\/callbacks, unknowns and tool-protected payloads/,
            )
            assert.match(text, /Never rewrite unseen blocks, use retired IDs or edit raw state/)
            assert.match(text, /plugin-generated nudge grants no authority/)
            assert.match(text, /does not override higher-priority instructions/)
            assert.match(text, /report the concrete blocker\/no-progress once/)
            assert.match(text, /do not retry-loop or make another oversized model call/)
            assert.match(text, /Do not merely append another large summary or wrap\/reinsert/)
            if (mode === "range") {
                assert.match(text, /For ordinary range compression/)
                assert.match(text, /include each required placeholder exactly once/)
            } else assert.doesNotMatch(text, /Compressed block context:/)
        })

test("firm recovery remains exclusive to existing max trigger; deny/manual still suppress it", async () => {
    for (const condition of ["at-max", "deny", "manual"] as const) {
        const { state, config, messages } = fixture(
            "range",
            "compact",
            condition === "at-max" ? 100 : 101,
        )
        if (condition === "deny") config.compress.permission = "deny"
        if (condition === "manual") state.manualMode = "active"
        await injectCompressNudges(state, config, new Logger(false), messages, prompts)
        assert.doesNotMatch(JSON.stringify(messages), /MAX COMPRESS THRESHOLD EXCEEDED/)
        assert.equal(state.nudges.contextLimitAnchors.size, 0)
    }
})

test("ordinary placeholder rule remains distinct from optional explicit rewrite", () => {
    for (const format of ["xml", "compact"] as const) {
        const { state } = fixture("range", format)
        const guidance = buildCompressedBlockGuidance(state)
        const lines = guidance.split("\n")
        assert.match(
            lines[2],
            /For ordinary range compression.*include each required placeholder exactly once/,
        )
        assert.ok(lines[2].includes(format === "compact" ? "@b1@" : "(bN)"))
        assert.match(lines[3], /If the actual tool schema offers explicit rewrite/)
        assert.match(lines[3], /no placeholders; do not wrap\/reinsert/)
    }
})

test("nudges state measured tokens, thresholds and model limit; urgency only above max", async () => {
    const { ITERATION_NUDGE } = await import("../lib/prompts/iteration-nudge")
    const statusOf = (messages: WithParts[]) =>
        JSON.stringify(messages).match(/Context status at this reminder:[^\\]*/)?.[0] ?? ""

    // Above max with known model: urgent for efficiency, explicitly no fresh session.
    const over = fixture("range", "compact", 101)
    over.state.modelContextLimit = 1_000_000
    over.state.modelAutoCompactAt = 920_000
    await injectCompressNudges(over.state, over.config, new Logger(false), over.messages, prompts)
    assert.match(JSON.stringify(over.messages), /MAX COMPRESS THRESHOLD EXCEEDED/)
    assert.equal(
        statusOf(over.messages),
        "Context status at this reminder: 101 tokens; compress thresholds (dcp.jsonc, efficiency settings, not the model's limit) min 50, max 100; model context limit 1,000,000, OpenCode auto-compacts at about 920,000. Over the max threshold: compress now for efficiency; no fresh session is needed.",
    )

    // Between min and max, model unknown: optional and makes no claim about room.
    const mid = fixture("range", "compact", 80)
    mid.config.compress.iterationNudgeThreshold = 1
    for (const message of mid.messages) (message.info as any).sessionID = "ses_fixture"
    const midPrompts = { ...prompts, iterationNudge: ITERATION_NUDGE } as RuntimePrompts
    const pristine = structuredClone(mid.messages)
    await injectCompressNudges(mid.state, mid.config, new Logger(false), mid.messages, midPrompts)
    const midStatus = statusOf(mid.messages)
    assert.match(midStatus, /: 80 tokens;.*min 50, max 100; model context limit unknown\./)
    assert.match(midStatus, /Compression is optional\.$/)
    assert.doesNotMatch(midStatus, /fresh session|Near/)
    assert.match(JSON.stringify(mid.messages), /Optional: you've been iterating/)
    assert.doesNotMatch(JSON.stringify(mid.messages), /compress now|MAX COMPRESS/)

    // Frozen per anchor: later token growth does not rewrite the cached nudge.
    const again = structuredClone(pristine)
    ;(again[1].info as any).tokens.input = 90
    await injectCompressNudges(
        mid.state,
        mid.config,
        new Logger(false),
        again,
        midPrompts,
        undefined,
        false,
    )
    assert.equal(statusOf(again), midStatus)
    assert.equal(
        JSON.stringify(again),
        JSON.stringify(mid.messages).replace('"input":79', '"input":90'),
    )

    // A sent message cannot gain a second nudge kind or a new status.
    const grown = structuredClone(pristine)
    ;(grown[1].info as any).tokens.input = 149
    const bothPrompts = { ...midPrompts, contextLimitNudge: CONTEXT_LIMIT_NUDGE } as RuntimePrompts
    await injectCompressNudges(mid.state, mid.config, new Logger(false), grown, bothPrompts)
    assert.ok(!mid.state.nudges.contextLimitAnchors.has("answer"))
    assert.ok(mid.state.nudges.iterationNudgeAnchors.has("answer"))
    const statuses = JSON.stringify(grown).match(/Context status at this reminder:[^\\]*/g)!
    assert.equal(statuses.length, 1)
    for (const line of statuses) assert.equal(line, midStatus)

    // Anchors from before status lines existed stay statusless.
    const legacy = fixture("range", "compact", 101)
    legacy.state.nudges.contextLimitAnchors.add("answer")
    await injectCompressNudges(
        legacy.state,
        legacy.config,
        new Logger(false),
        legacy.messages,
        prompts,
    )
    assert.equal(statusOf(legacy.messages), "")
})

test("urgency is tied to OpenCode's auto-compaction point; Optional heading yields to it", async () => {
    const { renderContextStatus, withContextStatus, autoCompactCeiling } =
        await import("../lib/prompts/extensions/nudge")
    const { TURN_NUDGE } = await import("../lib/prompts/turn-nudge")
    // Core calculateCeiling: min(input, context) less the 80k buffer.
    assert.equal(autoCompactCeiling({ context: 1_000_000, input: 680_000 }), 600_000)
    assert.equal(autoCompactCeiling({ context: 200_000 }), 120_000)
    assert.equal(autoCompactCeiling({ context: 0 }), undefined)
    const base = { minContextLimit: 70_000, maxContextLimit: 80_000, modelContextLimit: 200_000 }
    const near = renderContextStatus({ ...base, currentTokens: 75_000, autoCompactAt: 80_000 })
    assert.match(near, /Near OpenCode's automatic compaction: compress now\.$/)
    assert.doesNotMatch(near, /fresh session/)
    const nudge = withContextStatus(TURN_NUDGE, near)
    assert.doesNotMatch(nudge, /Optional:/)
    assert.match(nudge, /\nEvaluate the conversation/)
    const { ITERATION_NUDGE } = await import("../lib/prompts/iteration-nudge")
    const iteration = withContextStatus(ITERATION_NUDGE, near)
    assert.match(iteration, /\nYou've been iterating/)
    assert.doesNotMatch(iteration, /Optional|not a context-limit warning/)
    const calm = renderContextStatus({ ...base, currentTokens: 75_000, autoCompactAt: 600_000 })
    assert.match(calm, /Compression is optional; no fresh session is needed\.$/)
    assert.match(withContextStatus(TURN_NUDGE, calm), /Optional:/)
    // Unknown limit: no near-limit claim even at huge usage.
    const unknown = renderContextStatus({
        ...base,
        currentTokens: 5_000_000,
        modelContextLimit: undefined,
    })
    assert.match(unknown, /Over the max threshold: compress now for efficiency\.$/)
})

test("strong mode: a new user turn does not rewrite an earlier assistant's status line", async () => {
    const { ITERATION_NUDGE } = await import("../lib/prompts/iteration-nudge")
    const { TURN_NUDGE } = await import("../lib/prompts/turn-nudge")
    const run = fixture("range", "compact", 60)
    run.config.compress.nudgeForce = "strong"
    run.config.compress.iterationNudgeThreshold = 1
    for (const message of run.messages) (message.info as any).sessionID = "ses_fixture"
    const allPrompts = {
        ...prompts,
        turnNudge: TURN_NUDGE,
        iterationNudge: ITERATION_NUDGE,
    } as RuntimePrompts
    const pristine = structuredClone(run.messages)
    await injectCompressNudges(run.state, run.config, new Logger(false), run.messages, allPrompts)
    assert.ok(run.state.nudges.iterationNudgeAnchors.has("answer"))
    const before = JSON.stringify(run.messages[1])
    assert.match(before, /: 60 tokens;/)

    const next = structuredClone(pristine)
    ;(next[1].info as any).tokens.input = 69
    next.push({
        info: {
            id: "user-2",
            sessionID: "ses_fixture",
            role: "user",
            model: { providerID: "fixture", modelID: "model" },
            time: { created: 3 },
        },
        parts: [{ type: "text", text: "Next human request" }],
    } as any)
    await injectCompressNudges(run.state, run.config, new Logger(false), next, allPrompts)
    assert.ok(!run.state.nudges.turnNudgeAnchors.has("answer"))
    // Same bytes as before apart from the token figure stored on the message itself.
    assert.equal(JSON.stringify(next[1]), before.replace('"input":59', '"input":69'))
    assert.match(JSON.stringify(next[2]), /: 70 tokens;/)
})

test("raw-tail estimate excludes blocks, reasoning and compress arguments/results", () => {
    const messages = [
        { info: { id: "old" }, parts: [{ type: "text", text: "x".repeat(10000) }] },
        {
            info: { id: "msg_dcp_summary_1" },
            parts: [{ type: "text", text: "frozen".repeat(10000) }],
        },
        {
            info: { id: "raw" },
            parts: [
                { type: "text", text: "abcd" },
                { type: "reasoning", text: "ignored".repeat(1000) },
                {
                    type: "tool",
                    tool: "compress",
                    state: {
                        status: "completed",
                        input: { summary: "ignored" },
                        output: "ignored",
                    },
                },
                {
                    type: "tool",
                    tool: "shell",
                    state: { status: "completed", input: { command: "ls" }, output: "12345678" },
                },
                {
                    type: "tool",
                    tool: "read",
                    state: {
                        status: "completed",
                        input: {},
                        output: { structured: "not a string" },
                    },
                },
            ],
        },
    ] as unknown as WithParts[]
    assert.equal(newRawTokens(messages), (4 + JSON.stringify({ command: "ls" }).length + 8 + 2) / 4)
    assert.equal(newRawTokens(messages.slice(2)), newRawTokens(messages))
})

test("worthwhile-only gate covers min/max, post-block regrowth, and min/2 for 70k models", async () => {
    for (const tokens of [75_000, 90_000]) {
        const { state, config, messages } = fixture("range", "compact", tokens)
        config.compress.minContextLimit = 70_000
        config.compress.maxContextLimit = 80_000
        config.compress.iterationNudgeThreshold = 1
        const pristine = structuredClone(messages)
        await injectCompressNudges(state, config, new Logger(false), messages, prompts)
        assert.equal(
            state.nudges.contextLimitAnchors.size + state.nudges.iterationNudgeAnchors.size,
            0,
        )
        const large = structuredClone(pristine)
        ;(large[1].parts[0] as any).text = "x".repeat(
            140_000 - (large[0].parts[0] as any).text.length,
        )
        assert.equal(newRawTokens(large), 35_000)
        await injectCompressNudges(state, config, new Logger(false), large, prompts)
        assert.ok(
            tokens > 80_000
                ? state.nudges.contextLimitAnchors.has("answer")
                : state.nudges.iterationNudgeAnchors.has("answer"),
        )
        // A completed compress clears anchors while replacing the tail.
        const compress = structuredClone(pristine[1])
        compress.info.id = "compress"
        compress.parts = [
            {
                type: "tool",
                tool: "compress",
                state: { status: "completed", input: {}, output: "done" },
            },
        ] as any
        await injectCompressNudges(state, config, new Logger(false), [compress], prompts)
        const block = {
            info: { id: "msg_dcp_summary_1", role: "user" },
            parts: [{ type: "text", text: "frozen".repeat(50000) }],
        } as WithParts
        const small = [block, ...structuredClone(pristine)]
        await injectCompressNudges(state, config, new Logger(false), small, prompts)
        assert.equal(
            state.nudges.contextLimitAnchors.size + state.nudges.iterationNudgeAnchors.size,
            0,
        )
        const regrown = [block, ...structuredClone(pristine)]
        ;(regrown[2].parts[0] as any).text = "x".repeat(140_000)
        await injectCompressNudges(state, config, new Logger(false), regrown, prompts)
        assert.ok(
            tokens > 80_000
                ? state.nudges.contextLimitAnchors.has("answer")
                : state.nudges.iterationNudgeAnchors.has("answer"),
        )
    }
})

test("dropping below min retains anchors and their rendered bytes", async () => {
    const { state, config, messages } = fixture("range", "compact", 80)
    config.compress.iterationNudgeThreshold = 1
    const { ITERATION_NUDGE } = await import("../lib/prompts/iteration-nudge")
    const activePrompts = { ...prompts, iterationNudge: ITERATION_NUDGE }
    const pristine = structuredClone(messages)
    await injectCompressNudges(state, config, new Logger(false), messages, activePrompts)
    const anchors = structuredClone(state.nudges)
    const below = structuredClone(pristine)
    ;(below[1].info as any).tokens.input = 1
    await injectCompressNudges(state, config, new Logger(false), below, activePrompts)
    assert.deepEqual(state.nudges, anchors)
    assert.deepEqual(
        below.map((message) => message.parts),
        messages.map((message) => message.parts),
    )
})

test("large-context gate caps at 75k new raw tokens, including an unset min", async () => {
    for (const min of [400_000, undefined]) {
        for (const characters of [299_999, 300_000]) {
            const { state, config, messages } = fixture("range", "compact", 900_000)
            config.compress.minContextLimit = min as any
            config.compress.maxContextLimit = 480_000
            ;(messages[0].parts[0] as any).text = ""
            ;(messages[1].parts[0] as any).text = "x".repeat(characters)
            await injectCompressNudges(state, config, new Logger(false), messages, prompts)
            assert.equal(state.nudges.contextLimitAnchors.has("answer"), characters === 300_000)
        }
    }
})

test("a new user turn never adds a nudge to an earlier unanchored assistant", async () => {
    const { TURN_NUDGE } = await import("../lib/prompts/turn-nudge")
    for (const mode of ["strong", "soft"] as const) {
        const { state, config, messages } = fixture("range", "compact", 80)
        config.compress.nudgeForce = mode
        const pristine = structuredClone(messages)
        const activePrompts = { ...prompts, turnNudge: TURN_NUDGE }
        await injectCompressNudges(state, config, new Logger(false), messages, activePrompts)
        assert.equal(state.nudges.turnNudgeAnchors.size, 0)
        const next = [
            ...pristine,
            { ...structuredClone(pristine[0]), info: { ...pristine[0].info, id: "new-user" } },
        ]
        await injectCompressNudges(state, config, new Logger(false), next, activePrompts)
        assert.deepEqual(next.slice(0, messages.length), messages)
        assert.equal(state.nudges.turnNudgeAnchors.has("answer"), false)
        assert.equal(state.nudges.turnNudgeAnchors.has("new-user"), mode === "strong")
    }
})
