import type { SessionState } from "../state"
import { isIgnoredUserMessage } from "../messages/query"
import { isToolProtected } from "../protected-patterns"
import {
    getSubAgentId,
    isBackgroundSubagentStub,
    subagentReportOf,
} from "../subagents/subagent-results"
import { summaryHash } from "./summary"
import type { SearchContext, SelectionResolution } from "./types"

export function appendProtectedUserMessages(
    summary: string,
    selection: Pick<SelectionResolution, "messageIds">,
    searchContext: SearchContext,
    state: SessionState,
    enabled: boolean,
    includeCompressed = false,
): string {
    if (!enabled) return summary

    const userTexts: string[] = []

    for (const messageId of selection.messageIds) {
        const existingCompressionEntry = state.prune.messages.byMessageId.get(messageId)
        if (
            !includeCompressed &&
            existingCompressionEntry &&
            existingCompressionEntry.activeBlockIds.length > 0
        ) {
            continue
        }

        const message = searchContext.rawMessagesById.get(messageId)
        if (!message) continue
        if (message.info.role !== "user") continue
        if (isIgnoredUserMessage(message)) continue
        // Subagent reports become worker lines (see appendProtectedTools).
        if (subagentReportOf(message)) continue

        const parts = Array.isArray(message.parts) ? message.parts : []
        for (const part of parts) {
            if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
                userTexts.push(part.text)
                break
            }
        }
    }

    if (userTexts.length === 0) {
        return summary
    }

    const heading = "\n\nThe following user messages were sent in this conversation verbatim:"
    const body = userTexts.map((text) => `\n${text}`).join("")
    return summary + heading + body
}

export function appendProtectedPromptInfo(
    summary: string,
    selection: Pick<SelectionResolution, "messageIds">,
    searchContext: SearchContext,
    state: SessionState,
    enabled: boolean,
    includeCompressed = false,
): string {
    if (!enabled) return summary

    const protectedTexts: string[] = []

    for (const messageId of selection.messageIds) {
        const existingCompressionEntry = state.prune.messages.byMessageId.get(messageId)
        if (
            !includeCompressed &&
            existingCompressionEntry &&
            existingCompressionEntry.activeBlockIds.length > 0
        ) {
            continue
        }

        const message = searchContext.rawMessagesById.get(messageId)
        if (!message) continue
        if (message.info.role !== "user") continue
        if (isIgnoredUserMessage(message)) continue

        const parts = Array.isArray(message.parts) ? message.parts : []
        for (const part of parts) {
            if (part.type !== "text" || typeof part.text !== "string") continue

            protectedTexts.push(...extractProtectedPromptInfo(part.text))
        }
    }

    if (protectedTexts.length === 0) {
        return summary
    }

    const heading =
        "\n\nThe following protected prompt information was included in this conversation verbatim:"
    const body = protectedTexts.map((text) => `\n${text}`).join("")
    return summary + heading + body
}

export function extractProtectedPromptInfo(text: string): string[] {
    const protectedTexts: string[] = []
    const protectTagRegex = /<protect>([\s\S]*?)<\/protect>/gi

    for (const match of text.matchAll(protectTagRegex)) {
        const protectedText = match[1]?.trim()
        if (protectedText) {
            protectedTexts.push(protectedText)
        }
    }

    return protectedTexts
}

/**
 * Appends protected tool output (verbatim) and one recall line per worker. Subagent
 * reports and `subagent` output are never attached: the summary must carry their substance.
 */
export function appendProtectedTools(
    state: SessionState,
    summary: string,
    selection: Pick<SelectionResolution, "messageIds">,
    searchContext: SearchContext,
    protectedTools: string[],
    protectedFilePatterns: string[] = [],
    includeCompressed = false,
): string {
    const protectedOutputs: ProtectedOutput[] = []
    const workers = new Map<string, { state: string; description: string }>()
    const noteWorker = (id: string, state: string, description: unknown) => {
        const text = typeof description === "string" ? description.replace(/\s+/g, " ").trim() : ""
        const previous = workers.get(id)?.description ?? ""
        workers.delete(id) // re-insert: list workers in order of their latest event
        workers.set(id, { state, description: text || previous })
    }

    for (const messageId of selection.messageIds) {
        const existingCompressionEntry = state.prune.messages.byMessageId.get(messageId)
        if (
            !includeCompressed &&
            existingCompressionEntry &&
            existingCompressionEntry.activeBlockIds.length > 0
        ) {
            continue
        }

        const message = searchContext.rawMessagesById.get(messageId)
        if (!message) continue
        const report = subagentReportOf(message)
        if (report) noteWorker(report.childId, report.state, report.description)

        const parts = Array.isArray(message.parts) ? message.parts : []
        for (const part of parts) {
            if (part.type !== "tool" || !part.callID) continue
            if (part.tool === "task" || part.tool === "subagent") {
                const childId = getSubAgentId(part)
                if (childId)
                    noteWorker(
                        childId,
                        isBackgroundSubagentStub(part) ? "launched" : part.state.status,
                        (part.state.input as { description?: unknown } | undefined)?.description,
                    )
                continue
            }
            if (
                part.state?.status === "completed" &&
                part.state?.output &&
                isToolProtected(
                    part.tool,
                    part.state.input,
                    protectedTools,
                    protectedFilePatterns,
                    "metadata" in part.state ? part.state.metadata : undefined,
                )
            )
                protectedOutputs.push({
                    tool: part.tool,
                    output:
                        typeof part.state.output === "string"
                            ? part.state.output
                            : JSON.stringify(part.state.output),
                })
        }
    }

    const withTools = summary + renderProtectedTools(summary, protectedOutputs)
    return withTools + renderWorkerLines(withTools, workers)
}

export interface ProtectedOutput {
    tool: string
    output: string
}

/** Renders each distinct protected output once, keeping the latest copy in order. An exact
 * entry already present in `existing` (for example inside a nested block) is not repeated. */
export function renderProtectedTools(existing: string, outputs: ProtectedOutput[]): string {
    const keyOf = ({ tool, output }: ProtectedOutput) => JSON.stringify([tool, summaryHash(output)])
    const last = new Map(outputs.map((entry, index) => [keyOf(entry), index]))
    const entries = outputs
        .filter((entry, index) => last.get(keyOf(entry)) === index)
        .map(({ tool, output }) => `\n### Tool: ${tool}\n${output}`)
        .filter((entry) => !existing.includes(entry))
    if (entries.length === 0) return ""
    return (
        "\n\nThe following protected tools were used in this conversation as well:" +
        entries.join("")
    )
}

/** One line per worker (latest state wins), skipping lines already in `existing`. */
export function renderWorkerLines(
    existing: string,
    workers: Map<string, { state: string; description: string }>,
): string {
    const lines = [...workers]
        .map(([id, { state, description }]) => `- ${id} | ${state} | ${description}`)
        .filter((line) => !existing.includes(line))
    if (lines.length === 0) return ""
    return (
        "\n\n### Worker sessions\nReports are not kept here; the summary above is their retained record. " +
        "Use a session ID to continue that worker or to find it with recall.\n" +
        lines.join("\n")
    )
}
