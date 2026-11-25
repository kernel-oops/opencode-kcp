import type { Message } from "@opencode/ai/effect"
import type { Plugin } from "@opencode/plugin"

type History = Awaited<ReturnType<Plugin.Context["session"]["context"]>>

// Openings of notices that restate a source's whole value. Other notices (AGENTS.md diffs,
// "in addition to those previously listed", removals) are increments and are never superseded.
// Only the text's opening is tested, so for a multi-source notice only its first part can count.
const WHOLE: Record<string, string[]> = {
    "core/codemode": [
        "The Code Mode tool catalog has changed. This catalog supersedes the previous Code Mode tool catalog.",
        "# Code Mode\n\n",
    ],
    "core/date": ["Today's date is now: ", "Today's date: "],
}

const text = (message: Message) =>
    message.content.length === 1 && message.content[0]?.type === "text"
        ? message.content[0].text
        : undefined

/**
 * Instruction notices to leave out of the view: before the last message an active block covers, and
 * superseded by a later whole-value notice for every source they carry that is also before it. Both
 * ends sit inside compressed history, so the set changes only when a compress moves that boundary.
 */
export function supersededNotices(
    native: readonly Message[],
    entries: History,
    covered: (id: string) => boolean,
): Set<Message> {
    const omitted = new Set<Message>()
    const end = native.findLastIndex((message) => !!message.id && covered(message.id))
    if (end < 0) return omitted
    const stored = entries.flatMap((entry) =>
        entry.type === "system" &&
        entry.metadata?.notice === "instructions" &&
        Array.isArray(entry.metadata.instructionSources)
            ? [{ text: entry.text, sources: entry.metadata.instructionSources as string[] }]
            : [],
    )
    // Core renders notices in order as id-less system messages, so match them by text in order.
    const notices: Array<{ message: Message; text: string; sources: string[] }> = []
    let next = 0
    for (const message of native.slice(0, end)) {
        const body = message.role === "system" && !message.id ? text(message) : undefined
        if (body === undefined) continue
        const found = stored.findIndex((entry, index) => index >= next && entry.text === body)
        if (found < 0) continue
        next = found + 1
        notices.push({ message, text: body, sources: stored[found]!.sources })
    }
    const whole = new Set<string>()
    for (const notice of notices.reverse()) {
        if (notice.sources.length && notice.sources.every((source) => whole.has(source)))
            omitted.add(notice.message)
        for (const source of notice.sources)
            if (WHOLE[source]?.some((opening) => notice.text.startsWith(opening))) whole.add(source)
    }
    return omitted
}

/**
 * Core sends a summary compaction as its summary plus `<recent-context>`, the messages it kept
 * verbatim. Once an active block covers the first message after the compaction, so the history
 * that continues that tail is itself compressed, only the summary is rendered. Any unexpected
 * shape is left exactly as core built it.
 */
export function withoutRecent(
    messages: Message[],
    native: readonly Message[],
    entries: History,
    covered: (id: string) => boolean,
): Message[] {
    const compaction = entries[0]
    if (compaction?.type !== "compaction" || compaction.status !== "completed") return messages
    const recent = (compaction.metadata as { recent?: unknown } | undefined)?.recent
    if (typeof recent !== "string" || !recent) return messages
    const at = messages.findIndex((message) => message.id === compaction.id)
    const body = at < 0 ? undefined : text(messages[at]!)
    const tail = `\n\n<recent-context>\n${recent}\n</recent-context>\n</conversation-checkpoint>`
    if (
        body === undefined ||
        messages[at]!.role !== "user" ||
        !body.endsWith(tail) ||
        !covered(
            native
                .slice(native.findIndex((message) => message.id === compaction.id) + 1)
                .find(
                    (message) =>
                        !!message.id && (message.role === "user" || message.role === "assistant"),
                )?.id ?? "",
        )
    )
        return messages
    const result = [...messages]
    result[at] = {
        ...messages[at]!,
        content: [
            {
                ...messages[at]!.content[0]!,
                text: `${body.slice(0, -tail.length)}\n</conversation-checkpoint>`,
            },
        ],
    } as Message
    return result
}
