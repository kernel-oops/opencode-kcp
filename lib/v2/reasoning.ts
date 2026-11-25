import type { Message } from "@opencode/ai/effect"
import type { Plugin } from "@opencode/plugin"

type History = Awaited<ReturnType<Plugin.Context["session"]["context"]>>

// History entries the provider receives as user input, so each one opens a new turn.
const TURN = new Set(["user", "synthetic", "skill"])

/** True for the OpenAI provider packages (Responses replays encrypted reasoning; chat never does). */
export const isOpenAIPackage = (pkg: unknown) =>
    typeof pkg === "string" &&
    (pkg === "@opencode/ai/providers/openai" || pkg.startsWith("@opencode/ai/providers/openai/"))

/**
 * The request model's package from core's settled catalogue (`model.list()`, after every model
 * transform and with provider packages resolved). A transform-time cache is wrong: later
 * transforms, such as config `models[id].package`, can still change it. Unknown means undefined,
 * which keeps the reasoning.
 */
export async function settledPackage(
    list: (() => Promise<{ data?: unknown }>) | undefined,
    ref: { providerID: string; id: string },
): Promise<unknown> {
    if (typeof list !== "function") return undefined
    try {
        const models = (await list())?.data
        if (!Array.isArray(models)) return undefined
        return models.find((m) => m?.providerID === ref.providerID && m?.id === ref.id)?.package
    } catch {
        return undefined
    }
}

function withoutItemID<T extends { providerMetadata?: Record<string, unknown> }>(part: T): T {
    const metadata = part.providerMetadata
    if (!metadata) return part
    const kept = Object.fromEntries(
        Object.entries(metadata).flatMap(([key, value]) => {
            if (!value || typeof value !== "object" || !("itemId" in value)) return [[key, value]]
            const { itemId: _itemId, ...rest } = value as Record<string, unknown>
            return Object.keys(rest).length ? [[key, rest]] : []
        }),
    )
    const { providerMetadata: _providerMetadata, ...bare } = part
    return (Object.keys(kept).length ? { ...bare, providerMetadata: kept } : bare) as T
}

/** Assistant entries whose reasoning withoutEarlierReasoning drops (before the last turn inside a block). */
export function earlierAssistants(entries: History, covered: (id: string) => boolean): Set<string> {
    const lastCovered = entries.findLastIndex((entry) => covered(entry.id))
    const boundary = entries
        .slice(0, lastCovered + 1)
        .findLastIndex((entry) => TURN.has(entry.type))
    if (boundary <= 0) return new Set()
    return new Set(
        entries
            .slice(0, boundary)
            .filter((entry) => entry.type === "assistant")
            .map((entry) => entry.id),
    )
}

/**
 * OpenAI Responses requests replay every carried encrypted reasoning item, and the provider bills
 * it. Reasoning from before the current turn is not needed. Inside compressed history (before the
 * last message an active block covers), assistant messages that precede the latest user, synthetic
 * or skill entry there are sent without their reasoning parts, and their other parts lose the
 * provider item IDs, so the replay is ID-less like core's cross-model replay and no item refers to
 * a missing reasoning item. The boundary depends only on history and active block coverage, so
 * this transform changes the view only when coverage changes (compress, decompress, recompress or
 * a covered message vanishing), at install or on a model switch; the current turn keeps its
 * reasoning.
 */
export function withoutEarlierReasoning(
    messages: Message[],
    entries: History,
    covered: (id: string) => boolean,
    openai: boolean,
): Message[] {
    if (!openai) return messages
    const earlier = earlierAssistants(entries, covered)
    if (!earlier.size) return messages
    return messages.map((message) => {
        if (message.role !== "assistant" || !message.id || !earlier.has(message.id)) return message
        if (!message.content.some((part) => part.type === "reasoning")) return message
        return {
            ...message,
            content: message.content
                .filter((part) => part.type !== "reasoning")
                .map((part) => withoutItemID(part as any)),
        } as Message
    })
}
