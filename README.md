# claude-notifs

**Focus-aware desktop notifications for [Claude Code](https://code.claude.com)** — Windows · macOS · Linux
*(developed and tested on Windows; macOS and Linux support is implemented but so far untested — [reports welcome](https://github.com/sousben/claude-notifs/issues))*.

A toast pops when Claude **finishes responding**, **needs your input**, or **asks you to pick
an option** — but only if you've switched away from the window where you started the prompt.
Click it to jump back: to the exact window, and (VS Code / Cursor) the exact **session tab**.

<img src="assets/demo.gif" alt="Demo: working in another window, the toast pops, clicking it brings the Claude Code window back to the front">

It also warns you **just before a prompt cache expires**, so a quick follow-up keeps it warm:

<img src="assets/toast-cache-expiry.png" width="420" alt="Toast: prompt cache expires in 1 minute">

## Install

As a **plugin** (recommended — inside Claude Code):

```
/plugin marketplace add sousben/claude-notifs
/plugin install claude-notifs@claude-notifs
```

Then restart Claude Code. Everything is self-contained (zero npm dependencies — the
notifier binaries are vendored); Windows toast registration happens automatically at the
first session start.

**Manual** (no plugin system):

```sh
node install.js              # adds the hooks to ~/.claude/settings.json
node install.js --uninstall
```

Pick one method — installing both ways gives duplicate toasts.

## Requirements

- **Node.js ≥ 18** (Claude Code already requires it).
- **Windows 10/11** — works out of the box (the toast app ID is registered automatically).
- **macOS** *(untested)* — allow your terminal/IDE to control **System Events** (first-run
  prompt); set terminal-notifier to **Alerts** in Settings → Notifications for reliable clicks.
- **Linux** *(untested)* — needs `notify-send` (`libnotify`). Click-to-focus needs X11 +
  `xdotool` + libnotify ≥ 0.7.9; on Wayland toasts show but focus can't be tracked or raised.
  The installer warns about anything missing.

## How it works

One script, five [hooks](https://code.claude.com/docs/en/hooks):

| Event | Action |
| --- | --- |
| `SessionStart` | One-time Windows toast-appID registration (sentinel-guarded, no-op elsewhere) |
| `UserPromptSubmit` | Record the focused window + session; cancel that session's pending cache timers |
| `Stop` | If focus moved: toast "finished". Always: schedule the cache-expiry warning |
| `Notification` | If focus moved: toast the attention message |
| `PreToolUse` (`AskUserQuestion`) | If focus moved: toast "wants your attention to make a selection" |

- **Toast title** = the session's name (its editor tab title), so parallel sessions stay
  distinguishable; each session's timers and state are independent.
- **Click** = raise the window (Win32 `SetForegroundWindow` / `osascript` / `xdotool`), then
  select the session's tab via `vscode://anthropic.claude-code/open?session=<id>`.
- The hook returns immediately — toasts run in a detached child, errors are swallowed, so a
  prompt is never blocked. `<tmp>/claude-notify/hook.log` explains every decision.
- Delivery is direct, per-OS, with the binaries vendored in [vendor/](vendor/) (licenses
  there): **SnoreToast** on Windows (body clicks arrive only via its exit code),
  **terminal-notifier** on macOS (`-json` activation output), and the system
  **`notify-send`** on Linux (`--wait --action`). No npm dependencies.

### Cache-expiry warning

After each turn, the `Stop` hook reads the response's `usage`, sees which cache TTL(s) were
written, and schedules a toast — **30 s before** a ≤ 5 min cache expires, **1 min before** a
longer one. TTLs are read from the `usage` keys themselves, so new durations Anthropic may
ship are handled with no code change. Tune the `CACHE_WARN_*` constants at the top of
[notify.js](notify.js). A new prompt in a session resets that session's timers.

## Testing

```sh
node test/test.js             # 42 logic tests (dry-run, no live banners)
node notify.js __selftest__   # real toast in 5s: switch windows, click it -> should refocus
```

## Caveats

- Click the banner while it's on screen — clicks from the notification center don't register.
- Windows throttles rapid successive toasts; macOS focus is app-level (not per-window).
- Reading the foreground window adds ~100–300 ms to each hook.

## Customize

Map process names to friendly labels in `programName()` ([notify.js](notify.js)), then re-run
`node install.js`.
