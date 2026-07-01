#!/usr/bin/env node
/*
  notify.js - cross-platform toast notifications for Claude Code prompts.

  One script, four Claude Code hook events (see install.js):
    UserPromptSubmit -> record which window was focused when the prompt was made
    Stop             -> if focus moved away, toast "Claude finished responding"
    Notification     -> if focus moved away, toast the attention message
    PreToolUse(AskUserQuestion) -> if focus moved away, toast "Claude wants your attention..."

  A toast click refocuses the originating window, and (VS Code / Cursor) selects the
  originating session's tab via the vscode://anthropic.claude-code/open?session= deep link.

  Zero runtime dependencies: notifier binaries are vendored in ./vendor (see
  vendor/LICENSES.md) and driven directly per-OS:
    Windows -> vendored SnoreToast (click = exit code 0); focus via PowerShell
    macOS   -> vendored terminal-notifier (-json activationType); focus via osascript
    Linux   -> system notify-send (click via --wait/--action on libnotify>=0.7.9,
               X11 only); focus via xdotool. Wayland: no portable focus API -> the
               toast still shows but focus tracking / click-to-focus are unavailable.

  The hook returns immediately; the toast + click handling runs in a detached child
  (which waits for the click/timeout) so Claude Code is never held up.

  Test override env vars (see test/test.js):
    CLAUDE_NOTIFY_STATE_DIR     - state dir (default <tmp>/claude-notify)
    CLAUDE_NOTIFY_TEST_FG       - pretend this is the current foreground id
    CLAUDE_NOTIFY_DRYRUN        - "1": print the toast spec as JSON, don't show/spawn
    CLAUDE_NOTIFY_CACHE_TEST_MS - override the cache-expiry waits (fire fast in tests)
*/
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const APP_ID = 'Claude.Code.Notify'; // registered (Windows) by the __setup__ hook so banners are allowed
const STATE_DIR = process.env.CLAUDE_NOTIFY_STATE_DIR || path.join(os.tmpdir(), 'claude-notify');
// icons ship in ./assets; a same-named file in ~/.claude overrides (user customization)
function iconPath(name) { const c = path.join(os.homedir(), '.claude', name); try { return fs.existsSync(c) ? c : path.join(__dirname, 'assets', name); } catch (e) { return path.join(__dirname, 'assets', name); } }
const BIG_ICON = iconPath('claude.png');
const EXPIRES_ICON = iconPath('claude-expires.png'); // cache-expiry toast

// Prompt-cache expiry warning -- user-tunable lead times (wired into CACHE_WARN below):
const CACHE_WARN_SHORT_SECONDS = 30;  // warn this many seconds before a short-TTL cache expires
const CACHE_WARN_LONG_SECONDS  = 60;  // warn this many seconds before a longer-TTL cache expires
const CACHE_SHORT_TTL_MINUTES  = 5;   // a TTL <= this many minutes uses the short lead, else the long lead

function ensureDir(d) { try { fs.mkdirSync(d, { recursive: true }); } catch (e) {} }
function hookLog(m) {
  try { ensureDir(STATE_DIR); fs.appendFileSync(path.join(STATE_DIR, 'hook.log'), new Date().toISOString() + '  ' + m + '\n'); } catch (e) {}
}
function run(cmd, args) {
  try { return cp.execFileSync(cmd, args, { encoding: 'utf8', timeout: 8000, windowsHide: true }).trim(); }
  catch (e) { return ''; }
}
// parse JSON, tolerating a leading UTF-8 BOM (old PowerShell-written state files had one)
function readJson(s) { try { return JSON.parse(typeof s === 'string' && s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s); } catch (e) { return null; } }

// --- platform: read the current foreground window identity ------------------
// Returns { id, program } where id is a stable per-window string and program a
// human label. id is compared as a string to decide "did focus move?".
function getForeground() {
  if (process.env.CLAUDE_NOTIFY_TEST_FG) return { id: String(process.env.CLAUDE_NOTIFY_TEST_FG), program: 'Test' };
  if (process.platform === 'win32') {
    const ps = `
$ErrorActionPreference='SilentlyContinue'
Add-Type -Namespace N -Name W -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h,out uint p);'
$h=[N.W]::GetForegroundWindow(); $p=0; [void][N.W]::GetWindowThreadProcessId($h,[ref]$p)
$proc=Get-Process -Id $p -ErrorAction SilentlyContinue
[pscustomobject]@{ id="$([int64]$h)"; proc=$proc.ProcessName; exe=$proc.Path } | ConvertTo-Json -Compress`;
    const out = run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps]);
    try { const o = JSON.parse(out); return { id: o.id, program: programName(o.proc, o.exe) }; } catch (e) { return { id: '', program: '' }; }
  }
  if (process.platform === 'darwin') {
    const name = run('osascript', ['-e', 'tell application "System Events" to get name of first application process whose frontmost is true']);
    return { id: name, program: name };
  }
  // linux: X11 via xdotool. Wayland has no portable active-window API, so we can't
  // read focus there -> return empty (handleHook then can't suppress, so it notifies).
  if (isWayland()) return { id: '', program: '' };
  const id = run('xdotool', ['getactivewindow']);
  let name = '';
  if (id) name = run('xdotool', ['getwindowname', id]);
  return { id: id, program: name };
}

function isWayland() {
  return !!(process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland');
}

// --- platform: bring a window/app back to the foreground (on click) ---------
function focusWindow(id) {
  if (!id) return;
  if (process.platform === 'win32') {
    // The old C# toast received the click itself, so Windows granted it foreground
    // rights -> instant focus. We're a separate process with no input privilege, so
    // SetForegroundWindow is normally blocked by the foreground lock and a fighting
    // retry loop took ~seconds (and flickered). Instead, drop the lock for this
    // session (SPI_SETFOREGROUNDLOCKTIMEOUT=0) and focus in one shot; keep a single
    // AttachThreadInput retry for the rare miss (e.g. across virtual desktops).
    const hwnd = String(parseInt(id, 10) || 0);
    const ps = `
$ErrorActionPreference='SilentlyContinue'
Add-Type -Namespace F -Name W -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h,out uint p);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern uint GetCurrentThreadId();
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a,uint b,bool f);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool BringWindowToTop(System.IntPtr h);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h,int n);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool SystemParametersInfo(uint a,uint u,System.IntPtr p,uint f);
'@
$h=[System.IntPtr]${hwnd}
[void][F.W]::SystemParametersInfo(0x2001,0,[System.IntPtr]::Zero,0)
if([F.W]::IsIconic($h)){[void][F.W]::ShowWindow($h,9)}
[void][F.W]::BringWindowToTop($h)
if(-not [F.W]::SetForegroundWindow($h) -or [F.W]::GetForegroundWindow() -ne $h){
  $cur=[F.W]::GetCurrentThreadId(); $fp=0; $ft=[F.W]::GetWindowThreadProcessId([F.W]::GetForegroundWindow(),[ref]$fp)
  if($ft -ne 0 -and $ft -ne $cur){[void][F.W]::AttachThreadInput($cur,$ft,$true)}
  [void][F.W]::BringWindowToTop($h); [void][F.W]::SetForegroundWindow($h)
  if($ft -ne 0 -and $ft -ne $cur){[void][F.W]::AttachThreadInput($cur,$ft,$false)}
}`;
    run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps]);
  } else if (process.platform === 'darwin') {
    run('osascript', ['-e', 'tell application "' + id.replace(/"/g, '') + '" to activate']);
  } else if (!isWayland()) {
    run('xdotool', ['windowactivate', id]);  // X11 only; Wayland has no portable raise
  }
}

// --- session identification + click-to-tab ----------------------------------
// First line of the prompt, collapsed + truncated -- a human-friendly session label
// for the toast (hook payloads carry only a UUID session_id, no title).
function promptSnippet(text) {
  if (!text) return '';
  const s = String(text).replace(/\s+/g, ' ').trim();
  return s.length > 60 ? s.slice(0, 57) + '…' : s;
}

// Deep link that focuses a specific Claude session's TAB inside the editor. The OS
// window handle can only raise the whole window; this lets a click land on the right
// session when several are open in one window. Best-effort -- unknown editor or no
// session id -> '' (we just raise the window). Docs: vscode://anthropic.claude-code/open
function sessionDeepLink(sessionId, program) {
  if (!sessionId) return '';
  const p = (program || '').toLowerCase();
  const scheme = /cursor/.test(p) ? 'cursor' : /code/.test(p) ? 'vscode' : '';
  return scheme ? scheme + '://anthropic.claude-code/open?session=' + encodeURIComponent(sessionId) : '';
}

function openUri(uri) {
  if (process.platform === 'win32') run('powershell', ['-NoProfile', '-Command', "Start-Process '" + uri + "'"]);
  else if (process.platform === 'darwin') run('open', [uri]);
  else run('xdg-open', [uri]);
}

// On click: raise the editor window, then (if we can) select the session's tab.
function focusSession(spec) {
  focusWindow(spec.winId);
  if (spec.deepLink) openUri(spec.deepLink);
}

// --- program label mapping (Windows process -> friendly name) ---------------
function programName(proc, exe) {
  const base = (exe ? path.basename(exe) : (proc || '') + '.exe').toLowerCase();
  const map = [
    [/^code(-insiders)?\.exe$/, 'Visual Studio Code'], [/^cursor\.exe$/, 'Cursor'],
    [/^windowsterminal\.exe$/, 'Windows Terminal'], [/^powershell\.exe$/, 'Windows PowerShell'],
    [/^pwsh\.exe$/, 'PowerShell'], [/^cmd\.exe$/, 'Command Prompt'],
    [/^(pycharm|pycharm64)\.exe$/, 'PyCharm'], [/^(idea|idea64)\.exe$/, 'IntelliJ IDEA'],
    [/^(webstorm|webstorm64)\.exe$/, 'WebStorm'], [/^devenv\.exe$/, 'Visual Studio'],
  ];
  for (const [re, name] of map) if (re.test(base)) return name;
  return proc || 'Claude Code';
}

// --- folder label: repo root (+ git branch) ---------------------------------
function folderLabel(dir) {
  if (!dir) return null;
  let root = dir, branch = null;
  const top = run('git', ['-C', dir, 'rev-parse', '--show-toplevel']);
  if (top) root = top;
  let b = run('git', ['-C', dir, 'symbolic-ref', '--short', '-q', 'HEAD']);
  if (!b) b = run('git', ['-C', dir, 'rev-parse', '--short', 'HEAD']);
  if (b) branch = b;
  const name = path.basename(root);
  return branch ? name + ' (' + branch + ')' : name;
}

function statePath(sid) { return path.join(STATE_DIR, (sid || 'default').replace(/[^A-Za-z0-9._-]/g, '_') + '.json'); }

// --- prompt-cache expiry warning --------------------------------------------
// Anthropic prompt caches have a TTL (currently 5m or 1h). After each turn we read
// which TTL(s) were written and schedule a toast shortly before each would expire, so
// you can send a follow-up to keep it warm. The timers are detached child processes;
// the next prompt cancels them (a new turn resets the cache clock).
//
// Robust to new TTLs: the window is read straight off each
// `cache_creation.ephemeral_<dur>_input_tokens` key, so if Anthropic ships a new option
// (10m, 30m, 2h, ...) it's picked up automatically and warned per this rule:
const CACHE_WARN = {
  thresholdMs: CACHE_SHORT_TTL_MINUTES * 60 * 1000,
  short: { lead: CACHE_WARN_SHORT_SECONDS * 1000, label: secLabel(CACHE_WARN_SHORT_SECONDS) },  // TTL <= threshold
  long:  { lead: CACHE_WARN_LONG_SECONDS  * 1000, label: secLabel(CACHE_WARN_LONG_SECONDS) },    // TTL  > threshold
};

// 30 -> "30 seconds", 60 -> "1 minute", 120 -> "2 minutes" (for the toast wording).
function secLabel(s) { const m = s / 60; return Number.isInteger(m) ? m + (m === 1 ? ' minute' : ' minutes') : s + ' seconds'; }

// "5m" / "1h" / "30s" -> milliseconds (0 if unrecognized).
function parseTtl(tok) {
  const m = /^(\d+)([smhd])$/.exec(tok);
  return m ? parseInt(m[1], 10) * { s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2]] : 0;
}

// TTLs written this turn as { ms, tok }, sorted shortest-first. Reads every
// `ephemeral_<dur>_input_tokens` key that has tokens, so a new TTL needs no code change.
function cacheCreations(usage) {
  const cc = (usage && usage.cache_creation) || {};
  const out = [];
  for (const k of Object.keys(cc)) {
    const m = /^ephemeral_(.+)_input_tokens$/.exec(k);
    if (m && (parseInt(cc[k], 10) || 0) > 0) { const ms = parseTtl(m[1]); if (ms) out.push({ ms: ms, tok: m[1] }); }
  }
  return out.sort((a, b) => a.ms - b.ms);
}

// One warning timer per active TTL: wait = TTL - lead, lead picked by the rule above.
function cacheSchedules(usage) {
  return cacheCreations(usage).map(function (c) {
    const w = c.ms <= CACHE_WARN.thresholdMs ? CACHE_WARN.short : CACHE_WARN.long;
    return { ttlMs: c.ms, wait: Math.max(0, c.ms - w.lead), body: 'Prompt cache expires in ' + w.label };
  });
}

// Human label for logs / the dry-run plan (robust to arbitrary TTLs).
function cacheLabel(usage) {
  const c = cacheCreations(usage);
  if (c.length) return c.map(function (x) { return x.tok; }).join('+');
  if ((usage && parseInt(usage.cache_read_input_tokens, 10)) > 0) return 'cache-hit';
  return 'no caching';
}

// usage from the Stop payload, or the transcript's last assistant turn.
function getUsage(payload) {
  if (payload && payload.usage) return payload.usage;
  const tp = payload && payload.transcript_path;
  if (tp && fs.existsSync(tp)) {
    try {
      const lines = fs.readFileSync(tp, 'utf8').split(/\r?\n/).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        let e; try { e = JSON.parse(lines[i]); } catch (x) { continue; }
        if (e && e.message && e.message.usage) return e.message.usage;
        if (e && e.usage && (e.type === 'assistant' || e.role === 'assistant')) return e.usage;
      }
    } catch (x) {}
  }
  return null;
}

// The session's AI-generated title (the name shown on the editor tab). Claude writes a
// `{"type":"ai-title","aiTitle":...}` line to the transcript, so we scan backward for the
// latest one. The JSON.parse + type check rejects lines that merely mention the string.
// '' if none yet (new session). ponytail: full read -- a fixed tail is unreliable because
// the last ai-title can sit MBs back after a heavy turn; transcripts are usually a few MB.
function sessionTitle(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return '';
  try {
    const lines = fs.readFileSync(transcriptPath, 'utf8').split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].indexOf('"type":"ai-title"') === -1) continue;
      let e; try { e = JSON.parse(lines[i]); } catch (x) { continue; }
      if (e && e.type === 'ai-title' && e.aiTitle) return String(e.aiTitle);
    }
  } catch (e) {}
  return '';
}

function cancelCacheExpiry(state) {
  if (state && Array.isArray(state.cachePids)) for (const pid of state.cachePids) { try { process.kill(pid); } catch (e) {} }
}

// Spawn a helper (`node notify.js <args...>`) that must OUTLIVE this hook, and
// return its pid. On Windows, Claude Code runs hooks inside a Job Object with
// kill-on-close; Node's `detached` does NOT break a child out of that job, so a
// plain detached child is terminated the instant the hook exits -- before a toast
// can wait for a click, and long before a cache-expiry timer fires. We launch via
// WMI (Win32_Process.Create), which is hosted by WmiPrvSE outside our job, so the
// process survives. ShowWindow=SW_HIDE(0) starts node's console hidden (WMI doesn't
// honour windowsHide, so without this every alert flashes a node.exe console). The
// PS command is base64'd to dodge all quoting.
// ponytail: WMI shell-out costs ~300ms but it's the only job-flag-independent escape.
function spawnSurviving(args) {
  if (process.platform === 'win32') {
    try {
      const cmdline = [process.execPath, __filename].concat(args).map(p => '"' + p + '"').join(' ');
      const ps = "$ProgressPreference='SilentlyContinue';$si=([wmiclass]'Win32_ProcessStartup').CreateInstance();$si.ShowWindow=0;$r=([wmiclass]'Win32_Process').Create('" + cmdline.replace(/'/g, "''") + "',$null,$si);[Console]::Out.Write([string]$r.ProcessId)";
      const b64 = Buffer.from(ps, 'utf16le').toString('base64');
      const out = cp.execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', b64], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] });
      const pid = parseInt(out.trim(), 10);
      if (pid) return pid;
    } catch (e) { hookLog('spawnSurviving WMI failed, falling back: ' + e); }
  }
  // non-Windows (no kill-on-close job), or WMI fallback
  const child = cp.spawn(process.execPath, [__filename].concat(args), { detached: true, stdio: 'ignore' });
  child.unref();
  return child.pid;
}

// Schedule the warning timer(s) for this turn; returns the detached child PIDs.
function scheduleCacheExpiry(payload, state, cwd, sesTitle) {
  const usage = getUsage(payload);
  const schedules = cacheSchedules(usage);
  const label = cacheLabel(usage);
  const deepLink = sessionDeepLink(payload.session_id, state.program);
  const cacheIcon = fs.existsSync(EXPIRES_ICON) ? EXPIRES_ICON : BIG_ICON;
  const overrideMs = parseInt(process.env.CLAUDE_NOTIFY_CACHE_TEST_MS, 10) || 0; // tests fire fast
  if (process.env.CLAUDE_NOTIFY_DRYRUN === '1') {
    process.stdout.write('CACHE_PLAN ' + JSON.stringify({ strategy: label, waits: schedules.map(s => overrideMs || s.wait) }) + '\n');
    return [];
  }
  if (!schedules.length) return [];
  const pids = [];
  // cache-expiry toast is intentionally swapped vs the others: main text = time-to-expiry,
  // subtext = the session (title, else prompt snippet, else folder).
  const subtext = sesTitle || state.promptSnippet || folderLabel(state.cwd || cwd) || 'Claude Code';
  for (const sch of schedules) {
    const spec = { title: sch.body, body: subtext, winId: state.id, icon: cacheIcon, waitMs: overrideMs || sch.wait, deepLink: deepLink };
    const file = path.join(STATE_DIR, 'cache-' + Date.now() + '-' + Math.floor(Math.random() * 1e6) + '.json');
    fs.writeFileSync(file, JSON.stringify(spec));
    const pid = spawnSurviving(['__cache_expiry__', file]);
    if (pid) pids.push(pid);
    hookLog('cache-expiry scheduled in ' + Math.round(spec.waitMs / 1000) + 's (strategy=' + label + ', pid=' + pid + ')');
  }
  return pids;
}

// --- show the toast + handle the click (runs in a detached child) -----------
function showToast(spec) {
  if (process.env.CLAUDE_NOTIFY_DRYRUN === '1') { process.stdout.write('TOAST ' + JSON.stringify(spec) + '\n'); return; }
  if (process.platform === 'win32') return showToastWindows(spec);
  if (process.platform === 'linux') return showToastLinux(spec);
  return showToastMac(spec);
}

// macOS: drive the vendored terminal-notifier directly. With -json it blocks until
// click/timeout/dismiss and prints one JSON line whose activationType tells us what
// happened ("contentsClicked" = body click -> focus).
function showToastMac(spec) {
  const bin = path.join(__dirname, 'vendor', 'terminal-notifier.app', 'Contents', 'MacOS', 'terminal-notifier');
  const args = ['-title', spec.title || 'Claude Code', '-message', spec.body || '', '-timeout', '20', '-json'];
  if (spec.icon && fs.existsSync(spec.icon)) args.push('-contentImage', spec.icon, '-appIcon', spec.icon);
  let out = '';
  try { out = cp.execFileSync(bin, args, { encoding: 'utf8', timeout: 30000 }); }
  catch (e) { hookLog('terminal-notifier failed: ' + e.message); }
  let r = null; try { r = JSON.parse(out); } catch (e) {}
  const type = ((r && r.activationType) || '').toLowerCase();
  if (/click|activate/.test(type)) { hookLog('click -> focus ' + spec.winId); focusSession(spec); }
  else hookLog('toast closed (mac activationType=' + (type || 'none') + ')');
  process.exit(0);
}

// Linux: drive notify-send directly. node-notifier's notify-send backend silently drops
// `wait`/click (so notifier.on('click') never fires and the child would idle ~30s).
// Modern libnotify (>=0.7.9) supports `--wait` + `--action`: clicking the toast body
// prints the action key to stdout, which we use to focus. Older notify-send / no --action
// (or no notify-send at all) falls back to a plain fire-and-exit toast.
function showToastLinux(spec) {
  const title = spec.title || 'Claude Code', body = spec.body || '';
  const base = ['--app-name=Claude Code'];
  if (spec.icon && fs.existsSync(spec.icon)) base.push('--icon=' + spec.icon);
  if (spec.winId && !isWayland()) {  // click-to-focus needs a focusable winId (X11 only)
    try {
      const out = cp.execFileSync('notify-send', base.concat(['--wait', '--action=default=Focus', title, body]), { encoding: 'utf8', timeout: 35000 }).trim();
      if (out) { hookLog('click -> focus ' + spec.winId); focusSession(spec); }  // any action key => body was clicked
      return process.exit(0);
    } catch (e) { /* old notify-send without --wait/--action -> plain toast below */ }
  }
  try { cp.execFileSync('notify-send', base.concat([title, body]), { timeout: 8000, stdio: 'ignore' }); }
  catch (e) { hookLog('notify-send failed (install libnotify-bin?): ' + e.message); }
  process.exit(0);
}

// vendored SnoreToast (x64 only -- arm64 Windows runs it emulated, 32-bit Windows is EOL)
function snoretoastPath() { return path.join(__dirname, 'vendor', 'snoretoast-x64.exe'); }

// One-time Windows setup (SessionStart hook / install.js): register the toast appID so
// Windows shows banners -- a Start Menu shortcut carrying the AppUserModelID (via
// SnoreToast -install) plus header name/icon in the registry. The icon is copied to
// ~/.claude first so the registry never points into a plugin cache dir (which is
// replaced on plugin updates). Sentinel-guarded; idempotent anyway.
function windowsAppIdSetup() {
  if (process.platform !== 'win32') return;
  const sentinel = path.join(os.homedir(), '.claude', 'claude-notifs.appid-registered');
  if (fs.existsSync(sentinel)) return;
  try { cp.execFileSync(snoretoastPath(), ['-install', 'Claude Code.lnk', process.execPath, APP_ID], { stdio: 'ignore' }); } catch (e) {}
  const key = 'HKCU\\Software\\Classes\\AppUserModelId\\' + APP_ID;
  try { cp.execFileSync('reg', ['add', key, '/v', 'DisplayName', '/t', 'REG_SZ', '/d', 'Claude Code', '/f'], { stdio: 'ignore' }); } catch (e) {}
  try {
    const symbol = path.join(os.homedir(), '.claude', 'claude-symbol-light.png');
    fs.copyFileSync(path.join(__dirname, 'assets', 'claude-symbol-light.png'), symbol);
    cp.execFileSync('reg', ['add', key, '/v', 'IconUri', '/t', 'REG_SZ', '/d', symbol, '/f'], { stdio: 'ignore' });
  } catch (e) {}
  try { fs.writeFileSync(sentinel, new Date().toISOString()); } catch (e) {}
  hookLog('windows appID registered (' + APP_ID + ')');
}

// Windows: drive node-notifier's bundled SnoreToast directly. node-notifier reads the
// click result ONLY from SnoreToast's named pipe, but SnoreToast 0.7.0 reports a toast
// *body* click only through its EXIT CODE (0 = activated) -- it writes nothing to the
// pipe on a body click -- so node-notifier misses every click. We run SnoreToast with
// -pipeName (the wait mode that works on this OS; `-w` returns -1 here) and focus the
// originating window when it exits 0. Exit codes: 0=activated/clicked, 2=dismissed,
// 3=timed out -- verified, so 0 reliably means a real click (no spurious focus).
function showToastWindows(spec) {
  const snore = snoretoastPath();
  const net = require('net');
  const pipeName = '\\\\.\\pipe\\claude-notify-' + Date.now() + '-' + Math.floor(Math.random() * 1e6);
  const args = ['-appID', APP_ID, '-pipeName', pipeName, '-t', spec.title || 'Claude Code', '-m', spec.body || ''];
  if (spec.icon && fs.existsSync(spec.icon)) args.push('-p', spec.icon);
  const quit = () => setTimeout(() => process.exit(0), 50);
  // SnoreToast connects to this pipe to wait for activation; we only need it listening.
  const srv = net.createServer(() => {});
  srv.on('error', (e) => { hookLog('pipe error ' + e); });
  srv.listen(pipeName, () => {
    const p = cp.spawn(snore, args, { stdio: 'ignore' });
    p.on('error', (e) => { hookLog('snoretoast spawn error ' + e); try { srv.close(); } catch (x) {} quit(); });
    p.on('exit', (code) => {
      if (code === 0) { hookLog('click -> focus ' + spec.winId); focusSession(spec); }
      else hookLog('toast closed (snoretoast exit ' + code + ')');
      try { srv.close(); } catch (e) {}
      quit();
    });
  });
  setTimeout(() => process.exit(0), 30000); // safety: never hang forever
}

// --- hook entry: read the event JSON on stdin and dispatch ------------------
function handleHook(payload) {
  const evt = payload.hook_event_name;
  const sid = payload.session_id || 'default';
  const cwd = payload.cwd || process.cwd();
  ensureDir(STATE_DIR);

  if (evt === 'UserPromptSubmit') {
    let prev = null; try { prev = readJson(fs.readFileSync(statePath(sid), 'utf8')); } catch (e) {}
    cancelCacheExpiry(prev);   // a new turn resets the cache clock -> drop the old timers
    const fg = getForeground();
    const snippet = promptSnippet(payload.prompt);
    fs.writeFileSync(statePath(sid), JSON.stringify({ id: fg.id, program: fg.program, cwd: cwd, promptSnippet: snippet, cachePids: [] }));
    hookLog('UserPromptSubmit -> baseline id=' + fg.id + ' (' + fg.program + ')' + (snippet ? ' "' + snippet + '"' : ''));
    return;
  }
  if (evt === 'Stop' || evt === 'Notification' || evt === 'PreToolUse') {
    const sp = statePath(sid);
    if (!fs.existsSync(sp)) { hookLog(evt + ' -> no baseline, skip'); return; }
    const state = readJson(fs.readFileSync(sp, 'utf8'));
    if (!state) { hookLog(evt + ' -> unreadable state, skip'); return; }
    const fg = getForeground();
    const moved = !(fg.id && state.id && fg.id === state.id);
    // editor tab title -> toast title; only read the transcript when a toast will use it
    const sesTitle = (evt === 'Stop' || moved) ? sessionTitle(payload.transcript_path) : '';

    if (moved) {
      hookLog(evt + ' -> notify (baseline=' + state.id + ' current=' + fg.id + ')');
      let body;
      if (evt === 'Stop') body = 'Claude finished responding';
      else if (evt === 'PreToolUse') body = 'Claude wants your attention to make a selection';
      else body = payload.message || 'Claude needs your attention';
      if (!sesTitle) body += state.promptSnippet ? '\n"' + state.promptSnippet + '"' : (state.program ? '\n' + state.program : '');
      const spec = { title: sesTitle || folderLabel(state.cwd || cwd) || 'Claude Code', body: body, winId: state.id, icon: BIG_ICON, deepLink: sessionDeepLink(payload.session_id, state.program) };
      if (process.env.CLAUDE_NOTIFY_DRYRUN === '1') {
        showToast(spec);
      } else {
        // detach so the hook returns immediately; the child shows + waits + focuses
        const specFile = path.join(STATE_DIR, 'show-' + Date.now() + '-' + Math.floor(process.hrtime()[1] % 1e6) + '.json');
        fs.writeFileSync(specFile, JSON.stringify(spec));
        spawnSurviving(['__show__', specFile]);
      }
    } else {
      hookLog(evt + ' -> suppressed (still on baseline)');
    }

    // Prompt-cache expiry warning is scheduled on Stop, regardless of focus.
    if (evt === 'Stop') {
      const pids = scheduleCacheExpiry(payload, state, cwd, sesTitle);
      if (pids.length) { state.cachePids = pids; fs.writeFileSync(sp, JSON.stringify(state)); }
    }
    return;
  }
}

// --- main -------------------------------------------------------------------
function main() {
  if (process.argv[2] === '__setup__') {
    try { windowsAppIdSetup(); } catch (e) {}
    process.exit(0);
    return;
  }
  if (process.argv[2] === '__show__') {
    try { const spec = JSON.parse(fs.readFileSync(process.argv[3], 'utf8')); try { fs.unlinkSync(process.argv[3]); } catch (e) {} showToast(spec); }
    catch (e) { process.exit(0); }
    return;
  }
  if (process.argv[2] === '__selftest__') {
    // diagnostic: show a real toast in the current interactive session and log
    // what node-notifier reports on click/timeout. Switch to another window
    // during the 5s delay to see whether clicking refocuses this one.
    ensureDir(STATE_DIR);
    const fg = getForeground();
    hookLog('selftest -> baseline ' + fg.id + ' (' + fg.program + '), toast in 5s');
    const spec = { title: 'Claude notif self-test', body: 'Click me - should refocus ' + (fg.program || 'this window'), winId: fg.id, icon: BIG_ICON };
    setTimeout(() => showToast(spec), 5000);
    return;
  }
  if (process.argv[2] === '__cache_expiry__') {
    let spec; try { spec = JSON.parse(fs.readFileSync(process.argv[3], 'utf8')); try { fs.unlinkSync(process.argv[3]); } catch (e) {} }
    catch (e) { process.exit(0); return; }
    // ponytail: no liveness gate. The hook's process.ppid is a transient per-hook process
    // (dead within seconds), so an isAlive() check just suppressed every toast. A new
    // prompt already cancels pending timers (cancelCacheExpiry); the only thing we give up
    // is suppressing a toast after Claude is fully closed -- harmless, at most one stale toast.
    setTimeout(() => showToast(spec), spec.waitMs || 0);
    return;
  }
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch (e) {}
  let payload = {};
  if (raw && raw.trim()) { payload = readJson(raw) || {}; }
  try { handleHook(payload); } catch (e) { hookLog('ERROR ' + e); }
  process.exit(0);
}

// consumed by test/test.js (programName, cacheSchedules, cacheLabel) and install.js (CACHE_WARN, cacheSchedules)
module.exports = { programName, cacheSchedules, cacheLabel, CACHE_WARN };
if (require.main === module) main();
