// These format schemas are kept separate from the editable compress prompts
// so they cannot be modified via custom prompt overrides. The schemas must
// match the tool's input validation and are not safe to change independently.

import type { IdFormat } from "../../message-ids"

export function rangeFormat(format: IdFormat = "xml", supportsRewrite = false): string {
    const ids = format === "compact" ? "@4@ or @b1@ (include both @ characters)" : "mNNNN or bN"
    return `
THE FORMAT OF COMPRESS
Archive markers in historical outgoing arguments are not summary content or the original submission. Use the actual rendered summary/source, or stop.

\`\`\`
{
  topic: string,           // Short label (3-5 words) - e.g., "Auth System Exploration"
  content: [               // One or more ranges to compress
    {
      startId: string,     // Boundary ID at range start: ${ids}
      endId: string,       // Boundary ID at range end: ${ids}
      summary: string${supportsRewrite ? "," : ""}      // Complete technical summary replacing all content in range${supportsRewrite ? "\n      rewrite?: boolean   // Optional, no default is inserted" : ""}
    }
  ]
}
\`\`\`${
        supportsRewrite
            ? `

EXPLICIT SUMMARY REWRITE — V2 RANGE ONLY
Absent or false means ordinary range compression, including ordinary boundary ordering and old-summary placeholder reinsertion. These ordinary-only instructions do not apply to a true rewrite.
Use rewrite: true on EVERY entry for an explicit rewrite batch; never mix true with absent/false. Each entry's startId and endId must be the SAME active block ID rendered in the latest successful primary DCP view, not raw messages, inactive blocks or archives.
Replacement prose must contain no compressed-block placeholders. Every fully protected, wrapped successor must be strictly smaller under exact DCP tokenisation than its actual predecessor; equality or any growing member rejects the whole batch. Known protected raw output remains verbatim. Attested child payloads remain inline unless a fresh fetch matches their exact bytes, the payload is at most 40,000 characters and the child is verifiably idle: KCP may then render a hash/length/session pointer for recall_get, retaining the full payload in state for the read-only protectedReport RPC until native compaction retires the blocks. Missing originals or overlap rejects. Missing or incomplete child evidence is freshly fetched and attested for the successor only if its exact payload is already in the predecessor; unavailable, empty, changed or ambiguously reused child reports reject. Complete stored evidence stays authoritative and is never replaced by newer child output or current settings. Complete evidence concerns protected bytes, not historical or terminal finality. Do not write pointers yourself: KCP attaches and verifies them.
Lineage is retained, not a permanent archive. Native compaction retires blocks. Do not retry automatically after rejection or a committed/superseded outcome.
`
            : ""
    }`
}

export function messageFormat(format: IdFormat = "xml"): string {
    const ids =
        format === "compact"
            ? "@4@ (include both @ characters; omit priority labels)"
            : "mNNNN (ignore metadata attributes like priority)"
    return `
THE FORMAT OF COMPRESS
Archive markers in historical outgoing arguments are not summary content or the original submission. Use the actual rendered summary/source, or stop.

\`\`\`
{
  topic: string,           // Short label (3-5 words) for the overall batch
  content: [               // One or more messages to compress independently
    {
      messageId: string,   // Raw message ID only: ${ids}
      topic: string,       // Short label (3-5 words) for this one message summary
      summary: string      // Complete technical summary replacing that one message
    }
  ]
}
\`\`\``
}

export const RANGE_FORMAT_EXTENSION = rangeFormat()
export const MESSAGE_FORMAT_EXTENSION = messageFormat()
