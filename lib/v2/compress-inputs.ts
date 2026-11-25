import type { Message } from "@opencode/ai/effect"
import type { PluginConfig } from "../config"
import { matchesGlob } from "../protected-patterns"
import { shortenSummaryForView } from "../compress/summary"

/** Native arguments remain the audit source; successful calls have one stable outgoing form. */
export function shortenCompressSummaries(outgoing: Message[], config: PluginConfig): Message[] {
    if (config.compress.protectedTools.some((pattern) => matchesGlob("compress", pattern)))
        return outgoing
    const completed = new Set(
        outgoing.flatMap((message) =>
            message.content.flatMap((part) =>
                part.type === "tool-result" &&
                part.name === "compress" &&
                ["text", "json", "content"].includes(part.result.type)
                    ? [part.id]
                    : [],
            ),
        ),
    )
    return outgoing.map((message) => {
        if (message.role !== "assistant") return message
        let changed = false
        const content = message.content.map((part) => {
            if (
                part.type !== "tool-call" ||
                part.name !== "compress" ||
                !completed.has(part.id) ||
                !part.input ||
                typeof part.input !== "object" ||
                !Array.isArray((part.input as Record<string, unknown>).content)
            )
                return part
            const input = part.input as Record<string, any>
            const entries = input.content.map((entry: any) => {
                if (!entry || typeof entry.summary !== "string") return entry
                const summary = shortenSummaryForView(entry.summary)
                if (summary === entry.summary) return entry
                changed = true
                return { ...entry, summary }
            })
            return entries.some((entry: any, i: number) => entry !== input.content[i])
                ? { ...part, input: { ...input, content: entries } }
                : part
        })
        return changed ? { ...message, content } : message
    })
}
