# Changelog

## [1.6.0] - 2026-12-17

### Changed

- Default auto-compaction threshold lowered from 78% to 66%, so background preparation starts at 49.5% instead of 58.5% and the prepared summary is ready earlier.
- Background preparation can now also start on an absolute line: one safe turn (Pi's reserve or the model's output allowance, whichever is larger) of summarizable history above `keepRecentTokens`, whichever comes first with the percent line. Large or defaulted context windows previously never reached the percent line in realistic sessions, so no summary was ready when compaction came due.

## [1.4.0] - 2026-11-23

### Added

- Automatic mid-run compaction via Pi's actionable `turn_end` boundary (`CompactionEntryDraft`): when context usage reaches the configured threshold during a multi-turn tool run, the extension summarizes earlier history between completed tool batches and seamlessly continues the run without aborting or requiring `settings.json` alignment.
- Argument autocomplete (`getArgumentCompletions`) for `/compact-threshold` (`align on`, `align off`, `reset`).

### Changed

- Updated `tool_call` status reporting and `align on|off` notices to reflect native mid-run compaction at the configured threshold after each completed tool batch.
- Updated `describePiTrigger` to respect `compaction.enabled: false` and fall back to `ctx.getContextUsage().contextWindow` for virtual models.
- Aligned typecheck and SDK integration test baseline with `@earendil-works/pi-coding-agent` 1.6.0.

### Fixed

- Preserved cumulative `readFiles` / `modifiedFiles` tracking across consecutive mid-run boundary compactions (`fromHook: true`).
- Guarded `prepareBoundaryCompaction` against picking ephemeral preview IDs from earlier `turn_end` drafts as `firstKeptEntryId`, and captured `ctx.signal` before `await compact()` so stale session replacement cannot throw during `turn_end`.
- `clearPiAlignment()` (`align off` / `reset`) now deletes only `reserveTokens` from `compaction.modelOverrides[key]` so user-configured `keepRecentTokens` settings are preserved.
- `session_compact` and `tool_call` (when usage becomes unknown) now clear stale warning status lines from the footer.
- `/compact-threshold reset` now reminds the user to run `/reload` when aligned `settings.json` entries were removed.
- Fixed outdated documentation claiming `reserveTokens` raises the summary token cap (`0.8 × reserveTokens` only applied prior to Pi 1.4.0; Pi 1.4.0+ uses the model's output limit).

## [1.3.1] - 2026-10-04

- Previous release aligned with Pi 0.99.x–1.0.x with opt-in `align on|off`, `tool_call` status reporting, and `input` preflight compaction.
