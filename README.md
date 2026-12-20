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

Background preparation starts at 85% of the configured threshold, only after a completed turn when the agent will continue. With the default **78%** threshold, that means **66.3%** context usage. The extension uses your current model and Pi’s summarization instructions with thinking turned off.

At the threshold, Pi can apply the summary between tool batches or before your next prompt. While preparation is running, work can continue if there is room for Pi’s reserve and the model’s maximum output. If a completed summary and newer messages no longer fit, the extension skips that turn’s compaction. Pi’s own checks, manual `/compact` and overflow recovery still work as usual.

A small footer dot uses the theme's warning color while preparing, its success color when a summary is ready or compaction has finished, and its error color if preparation fails. A ready summary has not necessarily been applied yet.

Background work costs tokens even if you stop early. You may still wait if context grows quickly or the provider queues requests.

## Settings

- `/compact-threshold` shows your settings.
- `/compact-threshold 80` starts preparation at 68% and compacts at 80%.
- `/compact-threshold align on` aligns Pi’s own threshold for the current model. Use `align off` to undo it. Run `/reload` after either change.
- `/compact-threshold reset` restores 78% and removes managed alignment.

Settings remain in `~/.pi/agent/pi-auto-compact.json` for compatibility.
