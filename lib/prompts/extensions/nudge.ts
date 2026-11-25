import type { SessionState } from "../../state"
import { formatBlockRef } from "../../message-ids"

export function buildCompressedBlockGuidance(state: SessionState): string {
    const refs = Array.from(state.prune.messages.activeBlockIds)
        .filter((id) => Number.isInteger(id) && id > 0)
        .sort((a, b) => a - b)
        .map((id) => formatBlockRef(id, state.idFormat))
    const blockCount = refs.length
    const blockList = blockCount > 0 ? refs.join(", ") : "none"

    return [
        "Compressed block context:",
        `- Active compressed blocks in this session: ${blockCount} (${blockList})`,
        `- For ordinary range compression that includes a listed block, include each required placeholder exactly once using \`${state.idFormat === "compact" ? "@b1@" : "(bN)"}\`.`,
        "- If the actual tool schema offers explicit rewrite, review visible active-summary prose for obsolete detail: use rewrite: true with both boundaries naming the same eligible active block, a shorter current-state summary and no placeholders; do not wrap/reinsert the old summary when replacing it.",
    ].join("\n")
}

export function renderMessagePriorityGuidance(priorityLabel: string, refs: string[]): string {
    const refList = refs.length > 0 ? refs.join(", ") : "none"

    return [
        "Message priority context:",
        "- Higher-priority older messages consume more context and should be compressed right away if it is safe to do so.",
        `- ${priorityLabel}-priority message IDs before this point: ${refList}`,
    ].join("\n")
}

export function appendGuidanceToDcpTag(nudgeText: string, guidance: string): string {
    if (!guidance.trim()) {
        return nudgeText
    }

    const closeTag = "</dcp-system-reminder>"
    const closeTagIndex = nudgeText.lastIndexOf(closeTag)

    if (closeTagIndex === -1) {
        return nudgeText
    }

    const beforeClose = nudgeText.slice(0, closeTagIndex).trimEnd()
    const afterClose = nudgeText.slice(closeTagIndex)
    return `${beforeClose}\n\n${guidance}\n${afterClose}`
}

// Share of OpenCode's auto-compaction ceiling at which a nudge becomes urgent.
const NEAR_AUTO_COMPACT = 0.9
// shortcut: mirrors core compaction.buffer (opencode.json 80000); plugins cannot read it, update if it changes.
export const AUTO_COMPACT_BUFFER = 80_000
const RESERVE_MIN = 16_000
const RESERVE_SHARE = 0.15

/** Copy of core `calculateCeiling` (session/context-size.ts) with the configured buffer. */
export function autoCompactCeiling(
    limit: { context?: number; input?: number } | undefined,
    buffer = AUTO_COMPACT_BUFFER,
): number | undefined {
    const context = limit?.context ?? 0
    const input = limit?.input ?? 0
    const window = input > 0 ? (context > 0 ? Math.min(input, context) : input) : context
    if (!(window > 0)) return undefined
    if (buffer < window) return window - buffer
    return (
        window -
        Math.max(Math.floor(window * RESERVE_SHARE), window >= 2 * RESERVE_MIN ? RESERVE_MIN : 0)
    )
}

export const formatTokens = (value: number | undefined) =>
    value === undefined ? "unset" : String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")

export interface ContextStatus {
    currentTokens: number
    minContextLimit?: number
    maxContextLimit?: number
    modelContextLimit?: number
    autoCompactAt?: number
}

const URGENT = "compress now."

export function renderContextStatus(status: ContextStatus): string {
    const { currentTokens, minContextLimit, maxContextLimit, modelContextLimit, autoCompactAt } =
        status
    const known = autoCompactAt !== undefined
    const near = known && currentTokens >= autoCompactAt * NEAR_AUTO_COMPACT
    const overMax = maxContextLimit !== undefined && currentTokens > maxContextLimit
    const calm = known ? "; no fresh session is needed." : "."
    const verdict = near
        ? `Near OpenCode's automatic compaction: ${URGENT}`
        : overMax
          ? `Over the max threshold: compress now for efficiency${calm}`
          : `Compression is optional${calm}`
    const model =
        modelContextLimit === undefined
            ? "model context limit unknown"
            : `model context limit ${formatTokens(modelContextLimit)}${known ? `, OpenCode auto-compacts at about ${formatTokens(autoCompactAt)}` : ""}`
    return `Context status at this reminder: ${formatTokens(currentTokens)} tokens; compress thresholds (dcp.jsonc, efficiency settings, not the model's limit) min ${formatTokens(minContextLimit)}, max ${formatTokens(maxContextLimit)}; ${model}. ${verdict}`
}

export function withContextStatus(nudgeText: string, statusLine: string | undefined): string {
    if (!statusLine || !nudgeText.trim()) {
        return nudgeText
    }
    const openTag = "<dcp-system-reminder>"
    // An urgent status must not sit under an "Optional:" heading.
    if (statusLine.split("\n")[0].endsWith(URGENT))
        nudgeText = nudgeText
            .replace(
                /^(<dcp-system-reminder>\n)Optional: (.)/,
                (_, tag: string, first: string) => tag + first.toUpperCase(),
            )
            .replace(" This is an efficiency hint, not a context-limit warning.", "")
    return nudgeText.startsWith(openTag)
        ? `${openTag}\n${statusLine}${nudgeText.slice(openTag.length)}`
        : `${statusLine}\n${nudgeText}`
}
