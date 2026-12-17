# pi-silent-compact

Silent Compact aims to reduce waiting for context compaction so you and your agent can keep working. It prepares a summary in the background, without discarding newer messages or bypassing Pi’s safeguards.

When compaction is due, Pi can reuse the summary and keep newer messages and tool results intact. Older history is summarized, so its details may not all survive.

## Install

This fork of [pi-auto-compact](https://github.com/Chasen-Liao/pi-auto-compact) uses the same commands and settings. Remove the original first if installed.

```sh
pi remove npm:pi-auto-compact  # only if installed via npm
pi install git:github.com/andreasbalevik/pi-silent-compact
```

Restart Pi or run `/reload`.

## How it works

By default, preparation starts after a completed turn at **49.5%** context usage — or earlier, once the history above Pi's `keepRecentTokens` reaches one safe turn (the larger of Pi's reserve and the model's maximum output), whichever comes first. On large or defaulted windows that absolute line can be far below 49.5%. At **66%**, Pi can apply the summary between tool batches or before your next prompt. If preparation is still running, work can continue while the estimated context leaves room for Pi's reserve and the model's maximum output. Pi uses your current model and its built-in instructions. Manual `/compact` and overflow recovery still work as usual.

A small footer dot uses the theme's warning color while preparing, its success color when a summary is ready or compaction has finished, and its error color if preparation fails. A ready summary has not necessarily been applied yet.

Background work costs tokens even if you stop early. You may still wait if context grows quickly or the provider queues requests.

## Settings

- `/compact-threshold` shows your settings.
- `/compact-threshold 80` starts preparation at 60% at the latest and compacts at 80%. Preparation can also start earlier, once one safe turn of history sits above `keepRecentTokens`.
- `/compact-threshold align on` aligns Pi’s own threshold for the current model. Use `align off` to undo it. Run `/reload` after either change.
- `/compact-threshold reset` restores 66% and removes managed alignment.

Settings remain in `~/.pi/agent/pi-auto-compact.json` for compatibility.
