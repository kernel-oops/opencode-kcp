import { tool } from "../tool"

export function minimumReductionPercentSchema() {
    return tool.schema
        .number()
        .finite()
        .min(0)
        .max(100)
        .optional()
        .describe("Deprecated: accepted and ignored.")
}

export function validateMinimumReductionPercent(value: unknown): void {
    if (value === undefined) return
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100)
        throw new Error(
            "minimumReductionPercent must be a finite number from 0 to 100 when provided",
        )
}
