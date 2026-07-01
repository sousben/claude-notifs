#!/usr/bin/env node
/*
  install.js - MANUAL installer for the Claude Code toast notifier.
  (Prefer the plugin install -- see README. This script is the no-plugin fallback.)

  - Copies notify.js + assets + vendored notifier binaries into ~/.claude/claude-notifs
  - Windows: registers the toast appID (via notify.js __setup__) so banners are allowed
  - Adds the hooks (UserPromptSubmit, Stop, Notification, PreToolUse for
    AskUserQuestion) to ~/.claude/settings.json (your other settings/hooks kept)

  Usage:
    node install.js
    node install.js --uninstall
*/
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const HOME = os.homedir();
const REPO = __dirname;
// env overrides let the test suite target throwaway paths (and skip registry)
const INSTALL_DIR = process.env.CLAUDE_NOTIFY_INSTALL_DIR || path.join(HOME, '.claude', 'claude-notifs');
const SETTINGS = process.env.CLAUDE_NOTIFY_SETTINGS || path.join(HOME, '.claude', 'settings.json');

const TESTING = !!process.env.CLAUDE_NOTIFY_INSTALL_DIR;
const APP_ID = 'Claude.Code.Notify';
// identifies our hooks in settings.json: the node script + the legacy PowerShell
// script (so installing over an old PowerShell/exe install cleans it up, not dupes it)
const MARKERS = ['notify.js', 'claude-notify.ps1'];
const EVENTS = ['UserPromptSubmit', 'Stop', 'Notification']; // added without a matcher
const UNINSTALL = process.argv.includes('--uninstall');

function log(m) { process.stdout.write(m + '\n'); }
function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); }
function copy(src, dst) { fs.copyFileSync(src, dst); }

// ---- settings.json (BOM-free) ----------------------------------------------
function readSettings() {
  if (!fs.existsSync(SETTINGS)) return {};
  const t = fs.readFileSync(SETTINGS, 'utf8').replace(/^﻿/, '');
  if (!t.trim()) return {};
  try { return JSON.parse(t); } catch (e) { return {}; }
}
function writeSettings(s) {
  ensureDir(path.dirname(SETTINGS));
  if (fs.existsSync(SETTINGS)) copy(SETTINGS, SETTINGS + '.bak');
  fs.writeFileSync(SETTINGS, JSON.stringify(s, null, 2)); // no BOM
}
function isOurs(group) {
  return group && Array.isArray(group.hooks) &&
    group.hooks.some(h => typeof h.command === 'string' && MARKERS.some(m => h.command.includes(m)));
}
function removeOurHooks(s) {
  if (!s.hooks) return;
  for (const evt of EVENTS.concat('PreToolUse')) {
    if (!s.hooks[evt]) continue;
    const kept = (Array.isArray(s.hooks[evt]) ? s.hooks[evt] : [s.hooks[evt]]).filter(g => !isOurs(g));
    if (kept.length) s.hooks[evt] = kept; else delete s.hooks[evt];
  }
  if (Object.keys(s.hooks).length === 0) delete s.hooks;
}

// ---- Windows appID (registration itself lives in notify.js __setup__) -------
function startMenuShortcut() {
  return path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Claude Code.lnk');
}
function unregisterWindowsAppId() {
  try { fs.unlinkSync(startMenuShortcut()); } catch (e) {}
  try { cp.execFileSync('reg', ['delete', 'HKCU\\Software\\Classes\\AppUserModelId\\' + APP_ID, '/f'], { stdio: 'ignore' }); } catch (e) {}
  try { fs.unlinkSync(path.join(HOME, '.claude', 'claude-notifs.appid-registered')); } catch (e) {}
}

// ---- Linux runtime deps ----------------------------------------------------
// Linux toasts need the system notify-send (libnotify), and focus needs
// xdotool (X11 only). Warn early so a missing tool isn't a silent "nothing happens".
function checkLinuxDeps() {
  const has = (b) => { try { cp.execFileSync('sh', ['-c', 'command -v ' + b], { stdio: 'ignore' }); return true; } catch (e) { return false; } };
  if (!has('notify-send'))
    log('WARNING: `notify-send` not found - notifications will NOT appear. Install it: Debian/Ubuntu `sudo apt install libnotify-bin`, Fedora `sudo dnf install libnotify`, Arch `sudo pacman -S libnotify`.');
  if (process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland')
    log('NOTE: Wayland session detected - there is no portable focus API, so focus-aware suppression and click-to-focus are disabled (you get a toast on every event). Notifications still work.');
  else if (!has('xdotool'))
    log('NOTE: `xdotool` not found - focus-aware suppression and click-to-focus are disabled on X11. Install `xdotool` to enable them.');
}

// ---- uninstall -------------------------------------------------------------
if (UNINSTALL) {
  const s = readSettings();
  removeOurHooks(s);
  writeSettings(s);
  if (process.platform === 'win32' && !TESTING) unregisterWindowsAppId();
  try { fs.rmSync(INSTALL_DIR, { recursive: true, force: true }); } catch (e) {}
  log('Uninstalled. Hooks removed from ' + SETTINGS + '. Restart Claude Code.');
  process.exit(0);
}

// ---- install ---------------------------------------------------------------
ensureDir(INSTALL_DIR);
// remove leftovers from old installs: PowerShell/exe era files, and the npm era's
// node_modules (the notifier binaries are vendored now -- no npm install anymore)
try {
  for (const f of fs.readdirSync(INSTALL_DIR)) {
    if (/\.(dll|exe|pdb)$/i.test(f) || /^(claude-notify|cache-expiry-notif)\.ps1$/i.test(f) ||
        /\.deps\.json$|\.runtimeconfig\.json$/i.test(f) || /^package(-lock)?\.json$/i.test(f) ||
        /^claude-symbol.*\.png$/i.test(f)) {
      try { fs.unlinkSync(path.join(INSTALL_DIR, f)); } catch (e) {}
    }
  }
  fs.rmSync(path.join(INSTALL_DIR, 'node_modules'), { recursive: true, force: true });
} catch (e) {}
copy(path.join(REPO, 'notify.js'), path.join(INSTALL_DIR, 'notify.js'));
// notify.js resolves icons + notifier binaries relative to itself -> mirror assets/ + vendor/
fs.cpSync(path.join(REPO, 'assets'), path.join(INSTALL_DIR, 'assets'), { recursive: true });
fs.cpSync(path.join(REPO, 'vendor'), path.join(INSTALL_DIR, 'vendor'), { recursive: true });

if (!TESTING) {
  if (process.platform === 'win32') {
    try { cp.execFileSync(process.execPath, [path.join(INSTALL_DIR, 'notify.js'), '__setup__'], { stdio: 'ignore' }); } catch (e) {}
  }
  if (process.platform === 'linux') checkLinuxDeps();
}

const command = 'node "' + path.join(INSTALL_DIR, 'notify.js').replace(/\\/g, '/') + '"';
const s = readSettings();
removeOurHooks(s);
if (!s.hooks) s.hooks = {};
for (const evt of EVENTS) {
  const group = { hooks: [{ type: 'command', command: command }] };
  s.hooks[evt] = (s.hooks[evt] ? [].concat(s.hooks[evt]) : []).concat(group);
}
const ptu = { matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: command }] };
s.hooks.PreToolUse = (s.hooks.PreToolUse ? [].concat(s.hooks.PreToolUse) : []).concat(ptu);
writeSettings(s);

// cache-expiry settings, read straight from notify.js so there's one source of truth
const { CACHE_WARN, cacheSchedules } = require(path.join(REPO, 'notify.js'));
function fmtDelay(ms) { const s = Math.round(ms / 1000); const m = Math.floor(s / 60); return m ? (m + 'm' + (s % 60 ? (s % 60) + 's' : '')) : s + 's'; }
const sched = (tok) => cacheSchedules({ cache_creation: { ['ephemeral_' + tok + '_input_tokens']: 1 } })[0];
const ex5m = sched('5m'), ex1h = sched('1h');

log('');
log('Installed Claude toast notifications.');
log('  Script  : ' + path.join(INSTALL_DIR, 'notify.js'));
log('  Settings: ' + SETTINGS + '  (backup: ' + SETTINGS + '.bak)');
log('  Hooks   : ' + EVENTS.join(', ') + ', PreToolUse(AskUserQuestion)');
log('  Cache-expiry warnings: toast ' + CACHE_WARN.short.label + ' before a cache <= ' + fmtDelay(CACHE_WARN.thresholdMs) + ' expires, ' + CACHE_WARN.long.label + ' before a larger one. e.g.:');
log('    5m cache -> toast at ' + fmtDelay(ex5m.wait) + '  ("' + ex5m.body + '")');
log('    1h cache -> toast at ' + fmtDelay(ex1h.wait) + '  ("' + ex1h.body + '")');
log('');
log('Restart Claude Code, then run a prompt and switch to another window.');
