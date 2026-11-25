import type { SessionState, WithParts } from "../../state"
import type { Logger } from "../../logger"
import type { PluginConfig } from "../../config"
import type { RuntimePrompts } from "../../prompts/store"
import { formatMessageIdTag } from "../../message-ids"
import type { CompressionPriorityMap } from "../priority"
import { compressPermission } from "../../compress-permission"
import {
    getLastUserMessage,
    isIgnoredUserMessage,
    isProtectedUserMessage,
    messageHasCompress,
} from "../query"
import { saveSessionState } from "../../state/persistence"
import {
    appendToTextPart,
    appendToLastTextPart,
    appendToAllToolParts,
    createSyntheticTextPart,
    hasContent,
} from "../utils"
import {
    addAnchor,
    applyAnchoredNudges,
    countMessagesAfterIndex,
    findLastNonIgnoredMessage,
    getIterationNudgeThreshold,
    getNudgeFrequency,
    getModelInfo,
    isContextOverLimits,
    STRETCHES_HEAD,
} from "./utils"
import { formatTokens, renderContextStatus } from "../../prompts/extensions/nudge"

// Each compress rewrites the whole prompt cache: ask only once enough new raw conversation exists.
const MIN_NEW_TOKENS = 75_000
// shortcut: counts only raw content after the last block; upgrade if models leave large gaps before it.
export function newRawTokens(messages: WithParts[]): number {
    const lastBlock = messages.findLastIndex((message) =>
        message.info.id.startsWith("msg_dcp_summary"),
    )
    let characters = 0
    for (const message of messages.slice(lastBlock + 1))
        for (const part of message.parts) {
            if (part.type === "text") characters += part.text.length
            if (part.type === "tool" && part.tool !== "compress") {
                characters += JSON.stringify(part.state.input)?.length ?? 0
                if (part.state.status === "completed" && typeof part.state.output === "string")
                    characters += part.state.output.length
            }
        }
    return characters / 4
}

const STRETCH_MIN_TOKENS = 20_000
const STRETCH_MIN_SHARE = 0.1

/**
 * The largest raw runs outside every block, before the current turn, named by the boundary tags the
 * model sees, so a long session can find its bulk. `turnStart` is the native id of the current
 * turn's first message; without it nothing is named. `carried` adds reasoning tokens the request still
 * replays (OpenAI only). Empty when no run reaches 20k tokens or 10% of the view.
 */
export function uncoveredStretches(
    state: SessionState,
    messages: WithParts[],
    viewTokens: number,
    turnStart: string | undefined,
    carried: (message: WithParts) => number = () => 0,
): string {
    // The current turn starts at the last native user message (KCP summaries are user-role too).
    // Not in view (checkpointed or compressed away) means its position is unknown: name nothing.
    const end = turnStart === undefined ? -1 : messages.findIndex((m) => m.info.id === turnStart)
    if (end < 0) return ""
    // Only tags injectMessageIds renders (range mode) are usable as startId/endId.
    const tag = (message: WithParts) =>
        !isIgnoredUserMessage(message) &&
        (message.info.role === "user" || (message.info.role === "assistant" && hasContent(message)))
            ? state.messageIds.byRawId.get(message.info.id)
            : undefined
    const runs: { start: string; end: string; tokens: number; count: number }[] = []
    let run: (typeof runs)[number] | undefined
    // Untagged messages count only once a later tag closes the range around them.
    let pending = { tokens: 0, count: 0 }
    for (const message of messages.slice(0, end)) {
        if (message.info.id.startsWith("msg_dcp_summary")) {
            run = undefined
            continue
        }
        const ref = tag(message)
        if (!run) {
            if (!ref) continue
            run = { start: ref, end: ref, tokens: 0, count: 0 }
            runs.push(run)
            pending = { tokens: 0, count: 0 }
        }
        pending.tokens += newRawTokens([message]) + carried(message)
        pending.count++
        if (ref) {
            run.end = ref
            run.tokens += pending.tokens
            run.count += pending.count
            pending = { tokens: 0, count: 0 }
        }
    }
    const floor = Math.min(STRETCH_MIN_TOKENS, viewTokens * STRETCH_MIN_SHARE)
    const top = runs
        .filter((r) => r.tokens >= floor)
        .sort((a, b) => b.tokens - a.tokens)
        .slice(0, 3)
    if (!top.length) return ""
    const list = top
        .map((r) => `${r.start}–${r.end} (~${formatTokens(r.tokens)} tokens, ${r.count} messages)`)
        .join(", ")
    return `${STRETCHES_HEAD.slice(1)}${list}.\nIf compression is warranted, prefer ordinary ranges of finished work. Use these candidates only if their tags are still visible; keep active evidence and do not repeat the reminder in your reply.`
}

export const injectCompressNudges = async (
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
    prompts: RuntimePrompts,
    compressionPriorities?: CompressionPriorityMap,
    createAnchors = true,
    carriedReasoning?: (message: WithParts) => number,
    turnStart?: string,
): Promise<void> => {
    if (compressPermission(state, config) === "deny") {
        return
    }

    if (state.manualMode) {
        return
    }

    if (!createAnchors) {
        applyAnchoredNudges(state, config, messages, prompts, compressionPriorities)
        return
    }

    const lastMessage = findLastNonIgnoredMessage(messages)
    const lastAssistantMessage = messages.findLast((message) => message.info.role === "assistant")

    if (lastAssistantMessage && messageHasCompress(lastAssistantMessage)) {
        state.nudges.contextLimitAnchors.clear()
        state.nudges.turnNudgeAnchors.clear()
        state.nudges.iterationNudgeAnchors.clear()
        state.nudges.anchorStatus?.clear()
        await saveSessionState(state, logger)
        return
    }

    const { providerId, modelId } = getModelInfo(messages)
    let anchorsChanged = false

    const limits = isContextOverLimits(config, state, providerId, modelId, messages)
    const { overMaxLimit, overMinLimit } = limits
    const anchorSets = [
        state.nudges.contextLimitAnchors,
        state.nudges.turnNudgeAnchors,
        state.nudges.iterationNudgeAnchors,
    ]
    const anchorsBefore = anchorSets.map((anchors) => new Set(anchors))
    const newestId = messages.at(-1)?.info.id
    const canAnchor = (id: string) =>
        id === newestId && !anchorsBefore.some((anchors) => anchors.has(id))

    const worthIt =
        newRawTokens(messages) >=
        Math.min(MIN_NEW_TOKENS, (limits.minContextLimit ?? 2 * MIN_NEW_TOKENS) / 2)

    if (overMaxLimit && worthIt) {
        if (lastMessage && canAnchor(lastMessage.message.info.id)) {
            const interval = getNudgeFrequency(config)
            const added = addAnchor(
                state.nudges.contextLimitAnchors,
                lastMessage.message.info.id,
                lastMessage.index,
                messages,
                interval,
            )
            if (added) {
                anchorsChanged = true
            }
        }
    } else if (overMinLimit && worthIt) {
        const isLastMessageUser = lastMessage?.message.info.role === "user"

        if (
            isLastMessageUser &&
            lastAssistantMessage &&
            config.compress.nudgeForce === "strong" &&
            canAnchor(lastMessage.message.info.id)
        ) {
            const previousSize = state.nudges.turnNudgeAnchors.size
            state.nudges.turnNudgeAnchors.add(lastMessage.message.info.id)
            if (state.nudges.turnNudgeAnchors.size !== previousSize) {
                anchorsChanged = true
            }
        }

        const lastUserMessage = getLastUserMessage(messages)
        if (lastUserMessage && lastMessage) {
            const lastUserMessageIndex = messages.findIndex(
                (message) => message.info.id === lastUserMessage.info.id,
            )
            if (lastUserMessageIndex >= 0) {
                const messagesSinceUser = countMessagesAfterIndex(messages, lastUserMessageIndex)
                const iterationThreshold = getIterationNudgeThreshold(config)

                if (
                    lastMessage.index > lastUserMessageIndex &&
                    messagesSinceUser >= iterationThreshold &&
                    canAnchor(lastMessage.message.info.id)
                ) {
                    const interval = getNudgeFrequency(config)
                    const added = addAnchor(
                        state.nudges.iterationNudgeAnchors,
                        lastMessage.message.info.id,
                        lastMessage.index,
                        messages,
                        interval,
                    )

                    if (added) {
                        anchorsChanged = true
                    }
                }
            }
        }
    }

    const anchorsNow = new Set(anchorSets.flatMap((anchors) => [...anchors]))
    const anchorStatus = (state.nudges.anchorStatus ??= new Map())
    for (const id of anchorStatus.keys()) {
        if (!anchorsNow.has(id)) {
            anchorStatus.delete(id)
            anchorsChanged = true
        }
    }
    // Frozen per anchor: an anchored nudge must re-render identically on later turns.
    const status = renderContextStatus(limits)
    // Computed only when a new anchor needs it; frozen with the status line like the rest.
    let statusLine: string | undefined
    const frozenStatus = () =>
        (statusLine ??=
            config.compress.mode === "message"
                ? status
                : [
                      status,
                      uncoveredStretches(
                          state,
                          messages,
                          limits.currentTokens,
                          turnStart,
                          carriedReasoning,
                      ),
                  ]
                      .filter(Boolean)
                      .join("\n"))
    // A sent anchor never gains another kind or a new status line.
    // Anchors that predate this pass (including pre-status state) keep what they have.
    // Turn anchors render only on one role (see collectTurnNudgeAnchors); others keep their bytes.
    const turnRole = config.compress.nudgeForce === "strong" ? "user" : "assistant"
    const roles = new Map(messages.map((message) => [message.info.id, message.info.role]))
    for (const [index, anchors] of anchorSets.entries())
        for (const id of anchors)
            if (
                !anchorsBefore[index].has(id) &&
                (anchors !== state.nudges.turnNudgeAnchors || roles.get(id) === turnRole) &&
                anchorStatus.get(id) !== frozenStatus()
            ) {
                anchorStatus.set(id, frozenStatus())
                anchorsChanged = true
            }

    applyAnchoredNudges(state, config, messages, prompts, compressionPriorities)

    if (anchorsChanged) {
        await saveSessionState(state, logger)
    }
}

export const injectMessageIds = (
    state: SessionState,
    config: PluginConfig,
    messages: WithParts[],
    compressionPriorities?: CompressionPriorityMap,
): void => {
    if (compressPermission(state, config) === "deny") {
        return
    }

    for (const message of messages) {
        if (isIgnoredUserMessage(message)) {
            continue
        }

        const messageRef = state.messageIds.byRawId.get(message.info.id)
        if (!messageRef) {
            continue
        }

        const isBlockedMessage = isProtectedUserMessage(config, message)
        const priority =
            config.compress.mode === "message" && !isBlockedMessage
                ? compressionPriorities?.get(message.info.id)?.priority
                : undefined
        const tag = formatMessageIdTag(
            isBlockedMessage ? "BLOCKED" : messageRef,
            priority ? { priority } : undefined,
            state.idFormat,
        )

        if (message.info.role === "user") {
            let injected = false
            for (const part of message.parts) {
                if (part.type === "text") {
                    injected = appendToTextPart(part, tag) || injected
                }
            }

            if (injected) {
                continue
            }

            message.parts.push(createSyntheticTextPart(message, tag))
            continue
        }

        if (message.info.role !== "assistant") {
            continue
        }

        if (!hasContent(message)) {
            continue
        }

        if (appendToAllToolParts(message, tag)) {
            continue
        }

        if (appendToLastTextPart(message, tag)) {
            continue
        }

        const syntheticPart = createSyntheticTextPart(message, tag)
        const firstToolIndex = message.parts.findIndex((p) => p.type === "tool")
        if (firstToolIndex === -1) {
            message.parts.push(syntheticPart)
        } else {
            message.parts.splice(firstToolIndex, 0, syntheticPart)
        }
    }
}
