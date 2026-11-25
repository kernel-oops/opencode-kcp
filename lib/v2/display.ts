// Only visible provider text is scrubbed; tool arguments, signatures and opaque replay data stay untouched.
export function hideKcpContext(text: string, streaming = false): string {
    const opening = "\u003cdcp-system-reminder>"
    const closing = "\u003c/dcp-system-reminder>"
    let result = text
    for (;;) {
        const start = result.indexOf(opening)
        if (start < 0) break
        const end = result.indexOf(closing, start + opening.length)
        result = result.slice(0, start) + (end < 0 ? "" : result.slice(end + closing.length))
    }
    for (let length = streaming ? opening.length - 1 : 0; length > 0; length--) {
        if (!result.endsWith(opening.slice(0, length))) continue
        result = result.slice(0, -length)
        break
    }
    result = result.replace(/(?:\s*@(?!0)(?:\d+|b\d+|blocked)@(?:[ \t]+\[[a-z]*\]?)?)+\s*$/i, "")
    result = result.replace(
        /@(?:[1-9]\d*|b[1-9]\d*|blocked)@(?:[ \t]+\[(?:low|medium|high)\])?/gi,
        "",
    )
    return streaming
        ? result.replace(/(?:\s*@(?!0)(?:\d*|b\d*|b(?:l(?:o(?:c(?:k(?:e(?:d)?)?)?)?)?)?)?@?)$/i, "")
        : result
}

type ObjectValue = Record<string, unknown>
const object = (value: unknown): value is ObjectValue =>
    !!value && typeof value === "object" && !Array.isArray(value)

function full(item: unknown): void {
    if (!object(item)) return
    if (
        ["output_text", "text", "summary_text", "reasoning_text", "refusal"].includes(
            String(item.type),
        )
    ) {
        for (const key of ["text", "refusal"]) {
            if (typeof item[key] === "string") item[key] = hideKcpContext(item[key])
        }
    }
    // Do not walk function/tool-call objects: their strings are executable inputs, not display text.
    if (["message", "reasoning"].includes(String(item.type))) {
        for (const key of ["content", "summary"]) {
            if (Array.isArray(item[key])) item[key].forEach(full)
        }
    }
}

/** One filter per HTTP response or WebSocket model request; never share partial text across requests. */
export function createFrameFilter(streaming = true) {
    const parts = new Map<string, { text: string; sent: string }>()
    function delta(key: string, text: string, final = false) {
        const state = parts.get(key) ?? { text: "", sent: "" }
        state.text += text
        // A following reference tag may consume whitespace already seen in a previous delta.
        const cleaned = final
            ? hideKcpContext(state.text)
            : hideKcpContext(state.text, true).trimEnd()
        if (!cleaned.startsWith(state.sent))
            throw new Error("KCP display filter cannot retract emitted provider text")
        const next = cleaned.slice(state.sent.length)
        state.sent = cleaned
        if (final) parts.delete(key)
        else parts.set(key, state)
        return next
    }
    return (frame: string): string[] => {
        let event: unknown
        try {
            event = JSON.parse(frame)
        } catch {
            return [frame]
        }
        if (!object(event)) return [frame]
        const original = JSON.stringify(event)
        const before: ObjectValue[] = []
        const type = String(event.type)
        if (type === "response.created") parts.clear()
        const key = `${event.item_id}:${event.content_index ?? event.summary_index ?? 0}:${type.includes("reasoning") ? "reasoning" : "text"}`
        if (
            /^response\.(?:output_text|refusal|reasoning|reasoning_text|reasoning_summary_text)\.delta$/.test(
                type,
            ) &&
            typeof event.delta === "string"
        )
            event.delta = delta(key, event.delta)
        if (type === "response.refusal.done" && typeof event.refusal === "string") {
            if (parts.has(key)) {
                event.type = "response.refusal.delta"
                event.delta = delta(key, "", true)
            }
            event.refusal = hideKcpContext(event.refusal)
            parts.delete(key)
        }
        if (
            /^response\.(?:output_text|reasoning|reasoning_text|reasoning_summary_text)\.done$/.test(
                type,
            ) &&
            typeof event.text === "string"
        ) {
            // Responses ignores finals after a delta; flush the withheld suffix as a delta instead.
            if (parts.has(key)) {
                event.type = type.replace(/\.done$/, ".delta")
                event.delta = delta(key, "", true)
            }
            event.text = hideKcpContext(event.text)
            parts.delete(key)
        }
        if (["response.output_item.added", "response.output_item.done"].includes(type))
            full(event.item)
        if (
            [
                "response.content_part.added",
                "response.content_part.done",
                "response.reasoning_summary_part.added",
                "response.reasoning_summary_part.done",
            ].includes(type)
        )
            full(event.part)
        if (type === "response.completed" && object(event.response)) {
            if (Array.isArray(event.response.output)) event.response.output.forEach(full)
            parts.clear()
        }
        if (type === "content_block_start" && object(event.content_block)) {
            const block = event.content_block
            if (block.type === "text" && typeof block.text === "string")
                block.text = delta(`anthropic:${event.index}:text`, block.text)
        }
        // Thinking text is signed; modifying it while retaining its signature breaks the next request.
        if (type === "content_block_delta" && object(event.delta)) {
            if (event.delta.type === "text_delta" && typeof event.delta.text === "string")
                event.delta.text = delta(`anthropic:${event.index}:text`, event.delta.text)
        }
        if (type === "content_block_stop") {
            const text = delta(`anthropic:${event.index}:text`, "", true)
            if (text)
                before.push({
                    type: "content_block_delta",
                    index: event.index,
                    delta: { type: "text_delta", text },
                })
        }
        if (Array.isArray(event.choices)) {
            for (const choice of event.choices) {
                if (!object(choice)) continue
                if (
                    choice.finish_reason &&
                    !object(choice.delta) &&
                    ["content", "reasoning_content", "reasoning"].some((field) =>
                        parts.has(`chat:${choice.index}:${field}`),
                    )
                )
                    choice.delta = {}
                if (object(choice.delta)) {
                    for (const field of ["content", "reasoning_content", "reasoning"]) {
                        const value = choice.delta[field]
                        if (typeof value === "string" || choice.finish_reason) {
                            const text = delta(
                                `chat:${choice.index}:${field}`,
                                typeof value === "string" ? value : "",
                                !!choice.finish_reason,
                            )
                            if (typeof value === "string" || text) choice.delta[field] = text
                        }
                    }
                }
                if (object(choice.message)) {
                    for (const field of ["content", "reasoning_content", "reasoning"]) {
                        if (typeof choice.message[field] === "string")
                            choice.message[field] = hideKcpContext(choice.message[field])
                    }
                }
            }
        }
        if (Array.isArray(event.candidates)) {
            for (const candidate of event.candidates) {
                if (
                    object(candidate) &&
                    candidate.finishReason &&
                    !object(candidate.content) &&
                    parts.has(`gemini:${candidate.index ?? 0}:answer`)
                )
                    candidate.content = { parts: [] }
                if (
                    !object(candidate) ||
                    !object(candidate.content) ||
                    !Array.isArray(candidate.content.parts)
                )
                    continue
                candidate.content.parts.forEach((part) => {
                    if (
                        !object(part) ||
                        part.thought ||
                        part.thoughtSignature ||
                        typeof part.text !== "string"
                    )
                        return
                    part.text = streaming
                        ? delta(`gemini:${candidate.index ?? 0}:answer`, part.text)
                        : hideKcpContext(part.text)
                })
                if (candidate.finishReason) {
                    for (const key of [...parts.keys()]) {
                        if (!key.startsWith(`gemini:${candidate.index ?? 0}:`)) continue
                        const text = delta(key, "", true)
                        if (text) candidate.content.parts.push({ text })
                    }
                }
            }
        }
        // Non-streaming Responses and Anthropic bodies.
        if (Array.isArray(event.output)) event.output.forEach(full)
        if (type === "message" && Array.isArray(event.content)) event.content.forEach(full)
        const rewritten = JSON.stringify(event)
        return [
            ...before.map((item) => JSON.stringify(item)),
            rewritten === original ? frame : rewritten,
        ]
    }
}

export async function scrubResponse(response: Response): Promise<Response | undefined> {
    if (!response.body) return
    const contentType = response.headers.get("content-type") ?? ""
    if (contentType.includes("application/json")) {
        const text = await response.clone().text()
        const [filtered] = createFrameFilter(false)(text)
        if (filtered === text) return
        const headers = new Headers(response.headers)
        headers.delete("content-length")
        headers.delete("content-encoding")
        return new Response(filtered, {
            status: response.status,
            statusText: response.statusText,
            headers,
        })
    }
    if (!contentType.includes("text/event-stream")) return
    const filter = createFrameFilter()
    const decoder = new TextDecoder()
    const encoder = new TextEncoder()
    let buffer = ""
    const scrub = (block: string) => {
        const lines = block.split(/\r\n|\n|\r/)
        const data = lines
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).replace(/^ /, ""))
            .join("\n")
        if (!data) return block
        const frames = filter(data)
        if (frames.length === 1 && frames[0] === data) return block
        // Generated Anthropic flush deltas must have their own event name, not content_block_stop.
        const prefix = lines.filter(
            (line) => !line.startsWith("data:") && !line.startsWith("event:"),
        )
        return frames
            .map((frame) => {
                const event: unknown = JSON.parse(frame)
                return [
                    ...prefix,
                    ...(object(event) && typeof event.type === "string"
                        ? [`event: ${event.type}`]
                        : []),
                    `data: ${frame}`,
                ].join("\n")
            })
            .join("\n\n")
    }
    const drain = (controller: TransformStreamDefaultController<Uint8Array>, final = false) => {
        const boundary = /\r\n\r\n|\n\n|\r\r/g
        let start = 0
        let output = ""
        for (let match = boundary.exec(buffer); match; match = boundary.exec(buffer)) {
            output += scrub(buffer.slice(start, match.index)) + match[0]
            start = match.index + match[0].length
        }
        buffer = buffer.slice(start)
        if (final && buffer) {
            output += scrub(buffer)
            buffer = ""
        }
        if (output) controller.enqueue(encoder.encode(output))
    }
    const headers = new Headers(response.headers)
    headers.delete("content-length")
    headers.delete("content-encoding")
    return new Response(
        response.body.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
                transform(chunk, controller) {
                    buffer += decoder.decode(chunk, { stream: true })
                    drain(controller)
                },
                flush(controller) {
                    buffer += decoder.decode()
                    drain(controller, true)
                },
            }),
        ),
        { status: response.status, statusText: response.statusText, headers },
    )
}
