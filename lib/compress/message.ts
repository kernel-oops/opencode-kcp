import { tool } from "../tool"
import { MISSING_SUMMARY_MESSAGE, missingIdMessage } from "./summary"
import { minimumReductionPercentSchema } from "./low-yield"
import type { ToolContext } from "./types"
import { countTokens } from "../token-utils"
import { messageFormat } from "../prompts/extensions/tool"
import { formatMessageRef, type IdFormat } from "../message-ids"
import { formatIssues, formatResult, resolveMessages, validateArgs } from "./message-utils"
import {
    authoriseCompression,
    finalizeSession,
    prepareSession,
    type NotificationEntry,
} from "./pipeline"
import { exclusive } from "../state"
import { appendProtectedPromptInfo, appendProtectedTools } from "./protected-content"
import {
    allocateBlockId,
    allocateRunId,
    assertPlannedBlockIds,
    peekBlockIds,
    applyCompressionState,
    wrapCompressedSummary,
} from "./state"
import type { CompressMessageToolArgs } from "./types"
import { assembleChildEvidence } from "./protected-child-evidence"

function buildSchema(format: IdFormat) {
    return {
        minimumReductionPercent: minimumReductionPercentSchema(),
        topic: tool.schema
            .string()
            .describe(
                "Short label (3-5 words) for the overall batch - e.g., 'Closed Research Notes'",
            ),
        content: tool.schema
            .array(
                tool.schema
                    .object({
                        messageId: tool.schema
                            .string({
                                error: missingIdMessage("messageId", formatMessageRef(1, format)),
                            })
                            .describe(
                                `Raw message ID to compress (e.g. ${formatMessageRef(1, format)})`,
                            ),
                        topic: tool.schema
                            .string()
                            .describe("Short label (3-5 words) for this one message summary"),
                        summary: tool.schema
                            .string({ error: MISSING_SUMMARY_MESSAGE })
                            .describe("Complete technical summary replacing that one message"),
                    })
                    .strict(),
            )
            .describe("Batch of individual message summaries to create in one tool call"),
    }
}

export function createCompressMessageTool(ctx: ToolContext): ReturnType<typeof tool> {
    ctx.prompts.reload()
    const runtimePrompts = ctx.prompts.getRuntimePrompts()

    return tool({
        description: runtimePrompts.compressMessage + messageFormat(ctx.state.idFormat),
        args: buildSchema(ctx.state.idFormat),
        async execute(args, toolCtx) {
            const input = args as CompressMessageToolArgs
            validateArgs(input)
            const callId =
                typeof (toolCtx as unknown as { callID?: unknown }).callID === "string"
                    ? (toolCtx as unknown as { callID: string }).callID
                    : undefined

            await authoriseCompression(ctx, toolCtx, `Compress Message: ${input.topic}`)

            return exclusive(ctx.state, async () => {
                const { rawMessages, searchContext } = await prepareSession(ctx, toolCtx)
                // Compression applies only to the state prepared here (see assertPlannedBlockIds).
                const prune = ctx.state.prune.messages
                const { plans, skippedIssues, skippedCount } = await resolveMessages(
                    input,
                    searchContext,
                    ctx.state,
                    ctx.config,
                )

                if (plans.length === 0 && skippedCount > 0) {
                    throw new Error(formatIssues(skippedIssues, skippedCount))
                }

                const notifications: NotificationEntry[] = []

                const preparedPlans: Array<{
                    plan: (typeof plans)[number]
                    summaryWithTools: string
                }> = []

                for (const plan of plans) {
                    const summaryWithPromptInfo = appendProtectedPromptInfo(
                        plan.entry.summary,
                        plan.selection,
                        searchContext,
                        ctx.state,
                        ctx.config.compress.protectTags,
                    )

                    const summaryWithTools = appendProtectedTools(
                        ctx.state,
                        summaryWithPromptInfo,
                        plan.selection,
                        searchContext,
                        ctx.config.compress.protectedTools,
                        ctx.config.protectedFilePatterns,
                    )

                    preparedPlans.push({
                        plan,
                        summaryWithTools,
                    })
                }

                // Count every final stored summary before applying anything, so a counting
                // failure leaves no partial compression, counters or notifications behind.
                const plannedBlockIds = peekBlockIds(ctx.state, preparedPlans.length)
                const counted: Array<{
                    storedSummary: string
                    summaryTokens: number
                    protectedChildEvidence?: ReturnType<typeof assembleChildEvidence>
                }> = []
                for (const [index, { summaryWithTools, plan }] of preparedPlans.entries()) {
                    const storedSummary = wrapCompressedSummary(
                        plannedBlockIds[index],
                        summaryWithTools,
                        ctx.state.idFormat,
                    )
                    const protectedChildEvidence = ctx.nativeInputProof
                        ? assembleChildEvidence(
                              plannedBlockIds[index],
                              storedSummary,
                              plan.selection.messageIds,
                              plan.selection.toolIds,
                              [],
                              searchContext,
                              [],
                              prune.blocksById,
                          )
                        : undefined
                    counted.push({
                        storedSummary,
                        summaryTokens: await countTokens(storedSummary),
                        protectedChildEvidence,
                    })
                }
                assertPlannedBlockIds(ctx.state, prune, plannedBlockIds)

                const runId = allocateRunId(ctx.state)

                for (const [index, { plan, summaryWithTools }] of preparedPlans.entries()) {
                    const blockId = allocateBlockId(ctx.state)
                    const { storedSummary, summaryTokens, protectedChildEvidence } = counted[index]

                    applyCompressionState(
                        ctx.state,
                        {
                            topic: plan.entry.topic,
                            batchTopic: input.topic,
                            startId: plan.entry.messageId,
                            endId: plan.entry.messageId,
                            mode: "message",
                            runId,
                            compressMessageId: toolCtx.messageID,
                            compressCallId: callId,
                            summaryTokens,
                            ...(ctx.nativeInputProof
                                ? { originalSummary: plan.entry.summary }
                                : {}),
                            ...(ctx.nativeInputProof
                                ? {
                                      protectedChildEvidence,
                                  }
                                : {}),
                        },
                        plan.selection,
                        plan.anchorMessageId,
                        blockId,
                        storedSummary,
                        [],
                    )

                    notifications.push({
                        blockId,
                        runId,
                        summary: summaryWithTools,
                        summaryTokens,
                    })
                }

                await finalizeSession(ctx, toolCtx, rawMessages, notifications, input.topic)

                return formatResult(plans.length, skippedIssues, skippedCount)
            })
        },
    })
}
