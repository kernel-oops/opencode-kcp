import { createHash } from "node:crypto"

export function summaryHash(summary: string): string {
    // JSON escapes lone UTF-16 surrogates, unlike lossy direct UTF-8 encoding.
    return createHash("sha256").update(JSON.stringify(summary), "utf8").digest("hex")
}

/** Legacy outgoing-view marker: no longer emitted, but old histories still contain it. */
export const COMPRESS_INPUT_ARCHIVE_MARKER =
    "[DCP outgoing-view replacement after completion: not the original submitted argument; original argument retained in actual history. Not summary content.]"

/** Suffix of a replayed completed compress summary in the outgoing model view. */
export const SHORTENED_SUMMARY_SUFFIX = " … [shortened in this view]"
const SHORTENED_VIEW_LENGTH = 200

/** First ~200 characters, cut at a word boundary, for the outgoing view only. */
export function shortenSummaryForView(summary: string): string {
    if (summary.length <= SHORTENED_VIEW_LENGTH) return summary
    const head = summary.slice(0, SHORTENED_VIEW_LENGTH)
    const space = head.search(/\s\S*$/)
    return (space > 0 ? head.slice(0, space) : head).trimEnd() + SHORTENED_SUMMARY_SUFFIX
}

export const MISSING_SUMMARY_MESSAGE =
    "summary is required: write your own complete summary of everything in this range, in your own words. Earlier compress calls in this view show only shortened summaries; never copy them or leave summary out."

export const missingIdMessage = (field: string, example?: string) =>
    `${field} is required: copy an injected ID visible in the conversation${example ? ` (e.g. ${example})` : ""}; never leave it empty or out.`

/** Known archive metadata alone cannot replace a real summary. Quotations in prose can. */
export function validateSummaryContent(summary: string, prefix: string): void {
    const value = summary.trim().replace(/\s+/g, " ")
    if (
        value === COMPRESS_INPUT_ARCHIVE_MARKER ||
        /^\[DCP: original submitted summary remains in stored history; represented by active compression [1-9]\d*\.(?: NOT summary content\.)?\]$/.test(
            value,
        )
    ) {
        throw new Error(
            `${prefix}.summary is DCP archive metadata, NOT summary content. Use the actual rendered summary/source, or stop; never resubmit the archive marker as a replacement.`,
        )
    }
    if (value.endsWith("[shortened in this view]")) {
        throw new Error(
            `${prefix}.summary ends with "[shortened in this view]": that is a shortened copy of an earlier summary, shown only in this view, NOT summary content. Write your own complete summary of the selected range, in your own words.`,
        )
    }
}
