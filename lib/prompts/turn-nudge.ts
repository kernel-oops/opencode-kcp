export const TURN_NUDGE = `<dcp-system-reminder>
Optional: evaluate the conversation for compressible ranges. Context is between the compress thresholds, which are efficiency settings, not the model's limit.

If any messages are cleanly closed and unlikely to be needed again, use the compress tool on them.
If direction has shifted, compress earlier ranges that are now less relevant.

The goal is to filter noise and distill key information so context accumulation stays under control.
Keep active context uncompressed.
</dcp-system-reminder>
`
