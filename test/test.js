#!/usr/bin/env node
/*
  test.js - logic checks for the cross-platform notifier.

  Drives notify.js as a real subprocess (stdin JSON + env overrides) in dry-run
  mode and asserts the focus/decision logic, and unit-tests the pure helpers.
  Does NOT assert the live OS banner (that's environment-specific; see README).

  Run:  node test/test.js
*/
'use strict';
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const NOTIFY = path.join(__dirname, '..', 'notify.js');
const STATE = path.join(os.tmpdir(), 'claude-notify-test-' + process.pid);
fs.mkdirSync(STATE, { recursive: true });

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { console.log('  [PASS] ' + name); pass++; }
  else { console.log('  [FAIL] ' + name + (detail ? '  ' + detail : '')); fail++; }
}
function hook(payload, env) {
  const e = Object.assign({}, process.env, { CLAUDE_NOTIFY_STATE_DIR: STATE }, env || {});
  try { return cp.execFileSync(process.execPath, [NOTIFY], { input: JSON.stringify(payload), env: e, encoding: 'utf8' }).trim(); }
  catch (err) { return ''; }
}
// dry-run output is line-tagged: "TOAST <json>" (focus toast) / "CACHE_PLAN <json>" (cache plan)
function toastSpec(out) { const l = (out || '').split(/\r?\n/).find(x => x.startsWith('TOAST ')); return l ? JSON.parse(l.slice(6)) : null; }

// a git repo with a branch, so the title can show folder (branch)
const proj = path.join(STATE, 'demo-proj');
fs.mkdirSync(proj, { recursive: true });
const git = (a) => { try { cp.execFileSync('git', ['-C', proj].concat(a), { stdio: 'ignore' }); } catch (e) {} };
git(['init']); git(['checkout', '-b', 'feature']);
git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-m', 'init']);

console.log('=== focus + event logic (dry-run) ===');
hook({ hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd: proj }, { CLAUDE_NOTIFY_TEST_FG: '111' });
check('state written on submit', fs.existsSync(path.join(STATE, 's1.json')));

let spec = toastSpec(hook({ hook_event_name: 'Stop', session_id: 's1' }, { CLAUDE_NOTIFY_TEST_FG: '111', CLAUDE_NOTIFY_DRYRUN: '1' }));
check('Stop suppressed when window still focused', spec === null, "spec=" + JSON.stringify(spec));

spec = toastSpec(hook({ hook_event_name: 'Stop', session_id: 's1' }, { CLAUDE_NOTIFY_TEST_FG: '222', CLAUDE_NOTIFY_DRYRUN: '1' }));
check('Stop notifies when focus moved away', !!spec);
if (spec) {
  check('finished body text', /Claude finished responding/.test(spec.body), "body='" + spec.body + "'");
  check('folder name in title', /demo-proj/.test(spec.title), "title='" + spec.title + "'");
  check('branch name in title', /\(feature\)/.test(spec.title), "title='" + spec.title + "'");
  check('click-target id carried', spec.winId === '111', "winId='" + spec.winId + "'");
}

hook({ hook_event_name: 'UserPromptSubmit', session_id: 's2', cwd: proj }, { CLAUDE_NOTIFY_TEST_FG: '111' });
spec = toastSpec(hook({ hook_event_name: 'Notification', session_id: 's2', message: 'Permission required to run Bash' }, { CLAUDE_NOTIFY_TEST_FG: '222', CLAUDE_NOTIFY_DRYRUN: '1' }));
check('attention body uses message', spec && /Permission required to run Bash/.test(spec.body), "body='" + (spec && spec.body) + "'");

spec = toastSpec(hook({ hook_event_name: 'PreToolUse', session_id: 's2', tool_name: 'AskUserQuestion' }, { CLAUDE_NOTIFY_TEST_FG: '222', CLAUDE_NOTIFY_DRYRUN: '1' }));
check('PreToolUse selection body', spec && /Claude wants your attention to make a selection/.test(spec.body), "body='" + (spec && spec.body) + "'");

spec = toastSpec(hook({ hook_event_name: 'Stop', session_id: 'nope' }, { CLAUDE_NOTIFY_TEST_FG: '222', CLAUDE_NOTIFY_DRYRUN: '1' }));
check('no baseline -> no toast', spec === null);

// old PowerShell state files were written with a UTF-8 BOM -> must still parse
fs.writeFileSync(path.join(STATE, 'bom.json'), String.fromCharCode(0xFEFF) + JSON.stringify({ id: '111', program: 'VS Code', cwd: proj }));
spec = toastSpec(hook({ hook_event_name: 'Stop', session_id: 'bom' }, { CLAUDE_NOTIFY_TEST_FG: '222', CLAUDE_NOTIFY_DRYRUN: '1' }));
check('reads BOM-prefixed (legacy) state', !!spec && /Claude finished responding/.test(spec.body), "spec=" + JSON.stringify(spec));

console.log('\n=== program-name mapping ===');
const { programName, cacheSchedules, cacheLabel } = require(NOTIFY);
check('VS Code', programName('Code', 'C:\\x\\Code.exe') === 'Visual Studio Code');
check('PowerShell', programName('powershell', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe') === 'Windows PowerShell');
check('PyCharm', programName('pycharm64', 'C:\\jb\\pycharm64.exe') === 'PyCharm');
check('unknown -> proc name', programName('someapp', 'C:\\x\\someapp.exe') === 'someapp');

console.log('\n=== cache-expiry: TTL -> warning schedule (the "expiry window" logic) ===');
check('no usage -> no timers', cacheSchedules(null).length === 0);
check('empty usage -> no timers', cacheSchedules({}).length === 0);
check('reads only -> no timers', cacheSchedules({ cache_read_input_tokens: 999 }).length === 0);
const s5 = cacheSchedules({ cache_creation: { ephemeral_5m_input_tokens: 120 } });
check('5m TTL -> warn 30s before (270s)', s5.length === 1 && s5[0].wait === 270000 && /30 seconds/.test(s5[0].body));
const s1h = cacheSchedules({ cache_creation: { ephemeral_1h_input_tokens: 120 } });
check('1h TTL -> warn 1m before (3540s)', s1h.length === 1 && s1h[0].wait === 3540000 && /1 minute/.test(s1h[0].body));
check('5m + 1h -> two timers', cacheSchedules({ cache_creation: { ephemeral_5m_input_tokens: 60, ephemeral_1h_input_tokens: 60 } }).length === 2);
// robust to TTLs Anthropic hasn't shipped yet -- the <=5m / >5m rule still applies, no code change
const s10m = cacheSchedules({ cache_creation: { ephemeral_10m_input_tokens: 5 } });
check('future 10m TTL -> >5m rule -> warn 1m before', s10m.length === 1 && s10m[0].ttlMs === 600000 && s10m[0].wait === 540000 && /1 minute/.test(s10m[0].body));
const s2m = cacheSchedules({ cache_creation: { ephemeral_2m_input_tokens: 5 } });
check('future 2m TTL -> <=5m rule -> warn 30s before', s2m.length === 1 && s2m[0].ttlMs === 120000 && s2m[0].wait === 90000 && /30 seconds/.test(s2m[0].body));
check('label: 5m', cacheLabel({ cache_creation: { ephemeral_5m_input_tokens: 1 } }) === '5m');
check('label: 5m+1h', cacheLabel({ cache_creation: { ephemeral_5m_input_tokens: 1, ephemeral_1h_input_tokens: 1 } }) === '5m+1h');
check('label: cache-hit', cacheLabel({ cache_read_input_tokens: 5 }) === 'cache-hit');
check('label: no caching', cacheLabel({}) === 'no caching');

console.log('\n=== cache-expiry: scheduling on Stop (dry-run plan) ===');
function cachePlan(out) { const l = (out || '').split(/\r?\n/).find(x => x.startsWith('CACHE_PLAN')); return l ? JSON.parse(l.slice('CACHE_PLAN '.length)) : null; }
hook({ hook_event_name: 'UserPromptSubmit', session_id: 'sc', cwd: proj }, { CLAUDE_NOTIFY_TEST_FG: '111' });
// focus unchanged (111) so the "finished" toast is suppressed -> only the cache plan prints
let plan = cachePlan(hook({ hook_event_name: 'Stop', session_id: 'sc', usage: { cache_creation: { ephemeral_5m_input_tokens: 200 } } }, { CLAUDE_NOTIFY_TEST_FG: '111', CLAUDE_NOTIFY_DRYRUN: '1' }));
check('Stop schedules 5m warning', plan && plan.strategy === '5m' && plan.waits[0] === 270000, JSON.stringify(plan));
plan = cachePlan(hook({ hook_event_name: 'Stop', session_id: 'sc', usage: {} }, { CLAUDE_NOTIFY_TEST_FG: '111', CLAUDE_NOTIFY_DRYRUN: '1' }));
check('Stop with no caching schedules nothing', plan && plan.strategy === 'no caching' && plan.waits.length === 0, JSON.stringify(plan));

console.log('\n=== cache-expiry: timer fires / suppresses ===');
function runTimer(spec, env) {
  const f = path.join(STATE, 'ct-' + Math.random().toString(36).slice(2) + '.json');
  fs.writeFileSync(f, JSON.stringify(spec));
  const e = Object.assign({}, process.env, { CLAUDE_NOTIFY_STATE_DIR: STATE, CLAUDE_NOTIFY_DRYRUN: '1' }, env || {});
  try { return cp.execFileSync(process.execPath, [NOTIFY, '__cache_expiry__', f], { env: e, encoding: 'utf8', timeout: 6000 }).trim(); }
  catch (err) { return ''; }
}
let t = runTimer({ title: 'demo', body: 'Prompt cache expires in 30 seconds', winId: '111', waitMs: 200 });
check('timer fires after the wait', /Prompt cache expires in 30 seconds/.test(t), "out='" + t + "'");
t = runTimer({ title: 'demo', body: 'Prompt cache expires in 30 seconds', winId: '111', waitMs: 200, claudePids: [999999] });
check('timer fires regardless of a stale pid in the spec (no liveness gate)', /Prompt cache expires in 30 seconds/.test(t), "out='" + t + "'");

console.log('\n=== install / uninstall (isolated) ===');
const INSTALL = path.join(__dirname, '..', 'install.js');
const tmp = path.join(STATE, 'inst');
fs.mkdirSync(tmp, { recursive: true });
const setPath = path.join(tmp, 'settings.json');
const insDir = path.join(tmp, 'claude-notifs');
const icoPath = path.join(tmp, 'claude.png');
fs.writeFileSync(setPath, JSON.stringify({ theme: 'dark', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }] } }));
const env = { CLAUDE_NOTIFY_INSTALL_DIR: insDir, CLAUDE_NOTIFY_SETTINGS: setPath, CLAUDE_NOTIFY_ICON: icoPath };
function runInstall(extra) { try { return cp.execFileSync(process.execPath, [INSTALL].concat(extra || []), { env: Object.assign({}, process.env, env), encoding: 'utf8' }); } catch (e) { return (e.stdout || '') + (e.stderr || ''); } }
function countOurs(s) {
  let n = 0;
  for (const evt of ['UserPromptSubmit', 'Stop', 'Notification', 'PreToolUse'])
    for (const g of [].concat(s.hooks && s.hooks[evt] || []))
      for (const h of (g.hooks || [])) if ((h.command || '').includes('notify.js')) n++;
  return n;
}
const out1 = runInstall();
let s = JSON.parse(fs.readFileSync(setPath, 'utf8'));
check('install: 4 hooks added', countOurs(s) === 4, 'got ' + countOurs(s));
check('install: prints cache-expiry settings', /Cache-expiry warnings/.test(out1) && /4m30s/.test(out1) && /59m/.test(out1), 'out=' + JSON.stringify(out1));
check('install: PreToolUse matches AskUserQuestion', [].concat(s.hooks.PreToolUse)[0].matcher === 'AskUserQuestion');
check("install: user's Stop hook kept", JSON.stringify(s.hooks.Stop).includes('user-hook'));
check('install: unrelated setting preserved', s.theme === 'dark');
check('install: notify.js copied', fs.existsSync(path.join(insDir, 'notify.js')));
runInstall();
s = JSON.parse(fs.readFileSync(setPath, 'utf8'));
check('reinstall: still 4 hooks', countOurs(s) === 4, 'got ' + countOurs(s));
check('reinstall: user Stop hook single', (JSON.stringify(s.hooks.Stop).split('user-hook').length - 1) === 1);
runInstall(['--uninstall']);
s = JSON.parse(fs.readFileSync(setPath, 'utf8'));
check('uninstall: our hooks removed', countOurs(s) === 0);
check("uninstall: user's Stop hook preserved", JSON.stringify(s.hooks || {}).includes('user-hook'));
check('uninstall: install dir removed', !fs.existsSync(insDir));

fs.rmSync(STATE, { recursive: true, force: true });
console.log('\n==============================');
console.log('RESULT: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
