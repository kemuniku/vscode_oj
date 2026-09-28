'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');
const { fixturePath } = require('./helpers');
const { TerminalSession } = require('../src/terminal-session');
const { TerminalHistory, trimTerminalHistory, maxHistoryBytes, maxHistoryFiles } = require('../src/terminal-history');

function loadRunner(document = {}) {
  const sessions = [];
  const messages = [];
  const warnings = [];
  const commands = new Map();
  const reveals = [];
  const clipboard = { readText: async () => '' };
  class FakeSession {
    constructor(options) {
      Object.assign(this, options, { id: String(sessions.length), history: options.history || '', running: !options.historyOnly, lastActivityAt: Date.now() });
      this.input = [];
      sessions.push(this);
    }
    write(data) { this.input.push(data); }
    resize(cols, rows) { this.cols = cols; this.rows = rows; }
    flush() {}
    setActive(active) { this.active = active; }
    scheduleIdleStop() {}
    dispose() { this.disposed = true; }
  }
  const filePath = fixturePath("space 日本語's folder", "main.js");
  const vscode = {
    env: { clipboard },
    Uri: { file: (fsPath) => ({ scheme: 'file', fsPath }) },
    commands: { registerCommand: (name, callback) => { commands.set(name, callback); return {}; } },
    window: {
      onDidChangeActiveTextEditor: () => ({}),
      onDidCloseTerminal: () => ({}),
      createTerminal: () => assert.fail('Run mode must not open a VS Code terminal'),
      showWarningMessage: (message) => warnings.push(message)
    },
    workspace: {
      onDidChangeConfiguration: () => ({}),
      textDocuments: [{ uri: { scheme: 'file', fsPath: filePath }, isDirty: false, ...document }],
      getWorkspaceFolder: () => undefined,
      getConfiguration: () => ({ get: (key) => ({ commandTemplates: { js: 'node "${file}"' }, shellPath: 'bash' })[key] })
    }
  };
  const context = vm.createContext({
    require: (name) => name === 'vscode' ? vscode : name === './terminal-session' ? { TerminalSession: FakeSession } : require(name.startsWith('.') ? path.resolve(__dirname, '../src', name) : name),
    module: { exports: {} }, Buffer, process,
    testState: {
      target: { filePath, rootDir: fixturePath() },
      viewMode: 'run', terminalViewId: 7, terminalReady: true,
      panel: { viewColumn: 2, reveal: (...args) => reveals.push(args), webview: { postMessage: (message) => messages.push(message) } }
    }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/extension.js'), 'utf8'), context);
  vm.runInContext('panelState = testState;', context);
  return { context, sessions, messages, warnings, commands, reveals, clipboard };
}

test('oj tests switch other modes to Tests before compilation, preserving an existing Tests view', async () => {
  for (const mode of ['random', 'run', 'tests']) {
    const { context, reveals } = loadRunner();
    context.activate({ subscriptions: [], workspaceState: memoryMemento() });
    context.ensureTestWatcher = () => {};
    context.setPanelMode(mode);
    let rendered = 0;
    let started = false;
    context.renderPanel = () => { rendered++; };
    context.readCases = () => [{ name: 'sample-1' }];
    context.prepareSelectedTestDir = () => ({ testDir: fixturePath('test') });
    context.beginRun = () => 1;
    context.compileIfNeeded = () => {
      assert.equal(context.testState.viewMode, 'tests');
      started = true;
    };
    await context.runTestsFromCommand({});
    assert.equal(started, true);
    assert.equal(context.loadPanelMode(context.testState.target), 'tests');
    assert.equal(rendered, mode === 'tests' ? 0 : 1);
    assert.deepEqual(reveals, [[2, false]]);
  }
});

test('mode commands reveal the existing panel without running tests or restarting the terminal', () => {
  const { context, commands, reveals } = loadRunner();
  context.activate({ subscriptions: [], workspaceState: memoryMemento() });
  let rendered = 0;
  context.renderPanel = () => { rendered++; };
  context.runTests = () => assert.fail('Mode navigation must not start tests');
  context.runFileInTerminal = () => assert.fail('Mode navigation must not execute the file');
  for (const [command, mode] of [['showTests', 'tests'], ['showRandom', 'random'], ['showRun', 'run']]) {
    commands.get(`ojRunner.${command}`)();
    assert.equal(context.testState.viewMode, mode);
    assert.equal(context.loadPanelMode(context.testState.target), mode);
  }
  assert.equal(rendered, 3);
  commands.get('ojRunner.showRun')();
  assert.equal(rendered, 3); // Selecting the current mode must retain its DOM/input.
  assert.ok(reveals.every((args) => args[0] === 2 && args[1] === false));
});

test('Run shortcut focuses an already mounted terminal without resetting its contents', () => {
  const { context, commands, messages, sessions } = loadRunner();
  context.activate({ subscriptions: [] });
  context.handleTerminalMessage({ command: 'terminalReady', viewId: 7, cols: 80, rows: 24 });
  messages.length = 0;
  context.renderPanel = () => assert.fail('The existing Run view must remain mounted');
  commands.get('ojRunner.showRun')();
  assert.equal(sessions.length, 1);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].command, 'terminalFocus');
  assert.equal(messages[0].viewId, 7);
});

test('Run shortcut waits for the new view and focuses the restored terminal once', () => {
  const { context, commands, messages, sessions } = loadRunner();
  context.activate({ subscriptions: [] });
  context.handleTerminalMessage({ command: 'terminalReady', viewId: 7, cols: 80, rows: 24 });
  context.testState.viewMode = 'tests';
  context.renderPanel = () => {
    context.testState.terminalViewId++;
    context.testState.terminalReady = false;
  };
  messages.length = 0;
  commands.get('ojRunner.showRun')();
  assert.equal(messages.length, 0);
  context.handleTerminalMessage({ command: 'terminalReady', viewId: 7 });
  assert.equal(messages.length, 0);
  context.handleTerminalMessage({ command: 'terminalReady', viewId: 8, cols: 80, rows: 24 });
  assert.equal(sessions.length, 1);
  assert.equal(messages.at(-1).command, 'terminalReset');
  assert.equal(messages.at(-1).focus, true);
  context.renderPanel();
  context.handleTerminalMessage({ command: 'terminalReady', viewId: 9, cols: 80, rows: 24 });
  assert.equal(messages.at(-1).focus, false);
});

test('switching source files restores their individual modes and defaults to Tests', () => {
  const { context } = loadRunner();
  context.activate({ subscriptions: [], workspaceState: memoryMemento() });
  context.ensureTestWatcher = () => {};
  const renderedModes = [];
  context.renderPanel = () => renderedModes.push(context.testState.viewMode);
  context.resolveTarget = (editor) => ({ filePath: editor.document.uri.fsPath, rootDir: fixturePath() });
  const first = context.testState.target;
  const switchTo = (filePath) => context.syncPanelToEditor({ document: { uri: { scheme: 'file', fsPath: filePath } } });

  context.setPanelMode('run');
  switchTo(fixturePath('other.js'));
  assert.equal(context.testState.viewMode, 'tests');
  context.setPanelMode('random');
  switchTo(first.filePath);
  assert.equal(context.testState.viewMode, 'run');
  switchTo(fixturePath('other.js'));
  assert.equal(context.testState.viewMode, 'random');
  switchTo(fixturePath('new.js'));
  assert.equal(context.testState.viewMode, 'tests');
  assert.deepEqual(renderedModes, ['tests', 'run', 'random', 'tests']);

  // Refreshing the current file must retain the selection.
  context.setPanelMode('random');
  context.setPanelTarget(context.testState.target, false);
  assert.equal(context.testState.viewMode, 'random');
});

test('saved modes survive extension restart and invalid selections fall back to Tests', () => {
  const memento = memoryMemento();
  const first = loadRunner();
  first.context.activate({ subscriptions: [], workspaceState: memento });
  first.context.setPanelMode('random');

  const second = loadRunner();
  second.context.activate({ subscriptions: [], workspaceState: memento });
  second.context.ensureTestWatcher = () => {};
  const target = second.context.testState.target;
  second.context.testState.target = undefined;
  second.context.setPanelTarget(target, false);
  assert.equal(second.context.testState.viewMode, 'random');

  const unknown = { filePath: fixturePath('unknown.js') };
  memento.update(second.context.panelModeKey(unknown), 'invalid');
  second.context.setPanelTarget(unknown, false);
  assert.equal(second.context.testState.viewMode, 'tests');
});

test('mode navigation opens a missing panel and follows the active source before revealing', () => {
  const { context } = loadRunner();
  context.renderPanel = () => {};
  vm.runInContext('panelState = undefined;', context);
  let opened = false;
  context.openPanel = () => {
    opened = true;
    vm.runInContext('panelState = testState;', context);
  };
  const target = { filePath: fixturePath('other.js') };
  context.resolveTarget = () => target;
  context.setPanelTarget = (value) => { context.testState.target = value; };
  context.showPanelMode({}, 'random');
  assert.equal(opened, true);
  assert.equal(context.testState.viewMode, 'random');
  assert.equal(context.testState.target, target);
});

test('Run saves the file and starts an embedded session in its own directory', async () => {
  let saved = false;
  const { context, sessions, messages } = loadRunner({ isDirty: true, save: async () => { saved = true; return true; } });
  await context.runFileInTerminal();
  assert.equal(saved, true);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].filePath, context.testState.target.filePath);
  assert.ok(sessions[0].args.at(-1).endsWith(`node "${context.testState.target.filePath}"`));
  assert.equal(messages.at(-1).command, 'terminalReset');
  assert.equal(messages.at(-1).focus, true);
});

test('paste reads the VS Code clipboard and targets only the requesting live terminal', async () => {
  const { context, sessions, messages, clipboard } = loadRunner();
  context.openRunTerminal();
  clipboard.readText = async () => '日本語\n42\n';
  const request = { command: 'terminalPasteRequest', viewId: 7, sessionId: sessions[0].id };
  await context.handleTerminalMessage(request);
  assert.equal(messages.at(-1).command, 'terminalPaste');
  assert.equal(messages.at(-1).data, '日本語\n42\n');
  assert.equal(messages.at(-1).sessionId, sessions[0].id);
  let finishRead;
  clipboard.readText = () => new Promise((resolve) => { finishRead = resolve; });
  const pending = context.handleTerminalMessage(request);
  context.openRunTerminal();
  messages.length = 0;
  finishRead('stale clipboard');
  await pending;
  assert.equal(messages.length, 0);
  clipboard.readText = () => assert.fail('Stale or stopped terminals must not read the clipboard');
  await context.handleTerminalMessage(request);
  sessions[1].running = false;
  await context.handleTerminalMessage({ ...request, sessionId: sessions[1].id });
});

test('reexecution replaces the session and ignores input from the old terminal or view', async () => {
  const { context, sessions } = loadRunner();
  await context.runFileInTerminal();
  await context.runFileInTerminal();
  assert.equal(sessions[0].disposed, true);
  for (const message of [
    { viewId: 7, sessionId: sessions[0].id },
    { viewId: 6, sessionId: sessions[1].id }
  ]) context.handleTerminalMessage({ command: 'terminalInput', data: 'stale', ...message });
  assert.deepEqual(sessions[1].input, []);
  context.handleTerminalMessage({ command: 'terminalInput', data: '42\r', viewId: 7, sessionId: sessions[1].id });
  assert.deepEqual(sessions[1].input, ['42\r']);
});

test('returning to Run replays the same session; disposal closes every file session', () => {
  const { context, sessions, messages } = loadRunner();
  context.handleTerminalMessage({ command: 'terminalReady', viewId: 7, cols: 90, rows: 30 });
  assert.equal(sessions[0].args.join(' '), '-i');
  sessions[0].history = 'previous output';
  context.testState.terminalViewId = 8;
  context.handleTerminalMessage({ command: 'terminalReady', viewId: 8, cols: 100, rows: 32 });
  assert.equal(sessions.length, 1);
  assert.equal(messages.at(-1).data, 'previous output');
  assert.equal(sessions[0].cols, 100);
  context.testState.target = { filePath: fixturePath('other.js') };
  context.openRunTerminal();
  context.disposeRunTerminals();
  assert.ok(sessions.every((session) => session.disposed));
});

test('failed saves and switching files while saving do not start execution', async () => {
  const failed = loadRunner({ isDirty: true, save: async () => false });
  await failed.context.runFileInTerminal();
  assert.equal(failed.sessions.length, 0);
  assert.equal(failed.warnings.length, 1);
  let finishSave;
  const switched = loadRunner({ isDirty: true, save: () => new Promise((resolve) => { finishSave = resolve; }) });
  const run = switched.context.runFileInTerminal();
  switched.context.testState.target = { filePath: fixturePath('other.js') };
  finishSave(true);
  await run;
  assert.equal(switched.sessions.length, 0);
});

test('compilation precedes execution and a cache hit skips compilation', async () => {
  const { context, sessions } = loadRunner();
  context.buildExecutionPlan = () => ({ compileCommand: 'compile-main', runCommand: 'run-main', cacheHit: false });
  await context.runFileInTerminal();
  assert.ok(sessions[0].args.at(-1).endsWith('compile-main && run-main'));
  context.buildExecutionPlan = () => ({ compileCommand: 'compile-main', runCommand: 'run-main', cacheHit: true });
  await context.runFileInTerminal();
  assert.ok(sessions[1].args.at(-1).endsWith('run-main'));
  assert.ok(!sessions[1].args.at(-1).includes('compile-main'));
});

async function waitFor(session, predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate(session)) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for terminal: ${session.history}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function start(t, command, options = {}) {
  const session = new TerminalSession({
    filePath: fixturePath('main.py'), shell: 'bash', args: ['--noprofile', '--norc', '-c', command], onUpdate() {}, ...options
  });
  t.after(() => session.dispose());
  return session;
}

const unix = { skip: process.platform === 'win32' };
test('real PTY accepts input, renders ANSI output, and uses the source directory', unix, async (t) => {
  const session = start(t, 'test -t 0 && test -t 1 && printf "\\033[32mINPUT>\\033[0m"; read -r answer; printf "RESULT:%s:%s\\n" "$PWD" "$answer"');
  await waitFor(session, (s) => s.history.includes('INPUT>'));
  session.write('hello 日本語\r');
  await waitFor(session, (s) => !s.running);
  assert.match(session.history, /\x1b\[32mINPUT>/);
  assert.ok(session.history.includes(`RESULT:${path.dirname(session.filePath)}:hello 日本語`));
  assert.match(session.history, /Process exited with code 0/);
});

test('real PTY resize reaches the program and Ctrl+D ends input', unix, async (t) => {
  const session = start(t, 'printf "READY>"; read -r answer; stty size; cat');
  await waitFor(session, (s) => s.history.includes('READY>'));
  session.resize(97, 31);
  session.write('go\r');
  await waitFor(session, (s) => s.history.includes('31 97'));
  session.write('\x04');
  await waitFor(session, (s) => !s.running);
  assert.match(session.history, /Process exited with code 0/);
});

test('real PTY Ctrl+C interrupts a running program', unix, async (t) => {
  const session = start(t, 'printf "SLEEPING>"; sleep 30');
  await waitFor(session, (s) => s.history.includes('SLEEPING>'));
  session.write('\x03');
  await waitFor(session, (s) => !s.running);
  assert.ok(!session.history.includes('Process exited with code 0'));
});

test('disposing a live PTY ends its helper and foreground process', unix, async (t) => {
  const session = start(t, 'printf "SLEEPING>"; sleep 30');
  await waitFor(session, (s) => s.history.includes('SLEEPING>'));
  session.dispose();
  await waitFor(session, (s) => !s.running);
  assert.equal(session.child.exitCode !== null || session.child.signalCode !== null, true);
});

test('visible terminals survive inactivity; hidden terminals stop even while producing output', unix, async (t) => {
  const session = start(t, 'printf "KEEP_THIS_OUTPUT\\n"; while true; do printf "tick\\n"; sleep 0.02; done');
  session.setActive(true);
  await waitFor(session, (s) => s.history.includes('KEEP_THIS_OUTPUT'));
  session.idleTimeoutMs = 80;
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(session.running, true);
  session.setActive(false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  session.setActive(true); // Returning before the deadline cancels the stop.
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(session.running, true);
  session.setActive(false);
  const hiddenAt = session.lastActivityAt;
  session.write('\x1b[1;1R'); // Automatic cursor-position reply from a hidden webview.
  await waitFor(session, (s) => !s.running);
  assert.equal(session.lastActivityAt, hiddenAt);
  assert.equal(session.idleStopped, true);
  assert.match(session.history, /KEEP_THIS_OUTPUT/);
  assert.match(session.history, /Terminal stopped after inactivity/);
  assert.equal(session.child.exitCode !== null || session.child.signalCode !== null, true);
});

test('zero timeout disables idle stopping', unix, async (t) => {
  const session = start(t, 'printf "READY>"; sleep 30', { idleTimeoutMs: 0 });
  await waitFor(session, (s) => s.history.includes('READY>'));
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(session.running, true);
  assert.equal(session.idleTimer, undefined);
});

test('only the visible file in Run mode is exempt from idle stopping', () => {
  const { context, sessions } = loadRunner();
  context.openRunTerminal();
  assert.equal(sessions[0].active, true);
  context.testState.viewMode = 'tests';
  context.syncTerminalActivity();
  assert.equal(sessions[0].active, false);
  context.testState.viewMode = 'run';
  context.testState.panel.visible = false;
  context.syncTerminalActivity();
  assert.equal(sessions[0].active, false);
  context.testState.panel.visible = true;
  context.syncTerminalActivity();
  assert.equal(sessions[0].active, true);
  context.testState.target = { filePath: fixturePath('other.js') };
  context.openRunTerminal();
  assert.equal(sessions[0].active, false);
  assert.equal(sessions[1].active, true);
});

function memoryMemento() {
  const values = {};
  return {
    get: (key, fallback) => values[key] || fallback,
    update: (key, value) => { values[key] = JSON.parse(JSON.stringify(value)); return Promise.resolve(); }
  };
}

test('stopped history survives panel/extension restart without spawning another shell', async () => {
  const memento = memoryMemento();
  const first = loadRunner();
  first.context.activate({ subscriptions: [], workspaceState: memento });
  first.context.openRunTerminal();
  first.sessions[0].history = 'recent output\r\n[Terminal stopped after inactivity.]\r\n';
  first.sessions[0].running = false;
  first.sessions[0].onUpdate(first.sessions[0], '', false);
  await first.context.disposeRunTerminals();
  const next = loadRunner();
  next.context.activate({ subscriptions: [], workspaceState: memento });
  next.context.handleTerminalMessage({ command: 'terminalReady', viewId: 7, cols: 80, rows: 24 });
  assert.equal(next.sessions.length, 1);
  assert.equal(next.sessions[0].historyOnly, true);
  assert.equal(next.sessions[0].running, false);
  assert.match(next.messages.at(-1).data, /recent output/);
  assert.match(next.messages.at(-1).data, /inactivity/);
  await next.context.runFileInTerminal();
  assert.equal(next.sessions.length, 2);
  assert.equal(next.sessions[1].running, true);
});

test('history is bounded by UTF-8 bytes and file count, keeping the most recent tail', async () => {
  const memento = memoryMemento();
  const history = new TerminalHistory(memento);
  const large = '日本語🙂\n'.repeat(6000);
  for (let index = 0; index < 30; index++) {
    await history.save([{ filePath: fixturePath(`${index}.py`), history: large + `LATEST_${index}`, running: false, lastActivityAt: index }]);
  }
  const saved = memento.get('ojRunner.terminalHistory');
  assert.equal(saved.length, maxHistoryFiles);
  assert.equal(saved[0].filePath, fixturePath('29.py'));
  assert.equal(saved.at(-1).filePath, fixturePath('10.py'));
  assert.ok(saved.every((entry) => Buffer.byteLength(entry.history, 'utf8') <= maxHistoryBytes));
  assert.ok(saved.every((entry) => !entry.history.includes('\ufffd')));
  const restored = new TerminalHistory(memento);
  assert.equal(restored.get(fixturePath('0.py')), undefined);
  assert.match(restored.get(fixturePath('29.py')).history, /LATEST_29$/);
  assert.equal(trimTerminalHistory('short\r\n'), 'short\r\n');
  assert.equal(trimTerminalHistory(trimTerminalHistory(large)), trimTerminalHistory(large));
});

test('restoring history never creates a process or schedules an idle timer', () => {
  const session = new TerminalSession({ filePath: fixturePath('saved.py'), history: 'saved', historyOnly: true, onUpdate() {} });
  assert.equal(session.history, 'saved');
  assert.equal(session.child, undefined);
  session.setActive(true);
  session.setActive(false);
  session.resize(80, 24);
  assert.equal(session.idleTimer, undefined);
  session.dispose();
});

test('Nim release option persists and invalidates existing builds in both directions', (t) => {
  const { context } = loadRunner();
  context.activate({ subscriptions: [], workspaceState: memoryMemento() });
  const directory = fs.mkdtempSync(fixturePath('oj-nim-release-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'main.nim');
  fs.writeFileSync(filePath, 'echo 1\n');
  context.getCompileCacheDir = () => path.join(directory, 'build');
  context.testState.target = { filePath, rootDir: directory };
  assert.equal(context.loadProblemOptions(context.testState.target).nimReleaseEnabled, false);

  for (const enabled of [false, true, false]) {
    context.updateOjOptions({ nimReleaseEnabled: enabled });
    assert.equal(context.loadProblemOptions(context.testState.target).nimReleaseEnabled, enabled);
    const plan = context.buildExecutionPlan(filePath);
    assert.equal(plan.compileCommand.includes(' -d:release '), enabled);
    assert.equal(plan.compileCommand.includes(' -d:debug '), !enabled);
    assert.equal(plan.cacheHit, false);
    fs.writeFileSync(path.join(directory, 'build', process.platform === 'win32' ? 'main.exe' : 'main'), 'compiled');
    context.writeJsonFile(plan.metaPath, plan.signature);
    assert.equal(context.buildExecutionPlan(filePath).cacheHit, true);
  }
  context.updateOjOptions({ nimReleaseEnabled: true });
  assert.doesNotMatch(context.getCompileCommand(fixturePath('main.cpp'), 'cpp', fixturePath('main')), /-d:release/);
  context.ensureTestWatcher = () => {};
  context.setPanelTarget({ filePath: path.join(directory, 'other.nim'), rootDir: directory }, false);
  assert.equal(context.testState.nimReleaseEnabled, false);
  context.setPanelTarget({ filePath, rootDir: directory }, false);
  assert.equal(context.testState.nimReleaseEnabled, true);
});

test('Nim release shortcut toggles and saves the option while updating the checkbox', () => {
  const { context, commands, messages } = loadRunner();
  context.activate({ subscriptions: [], workspaceState: memoryMemento() });
  context.testState.target.filePath = fixturePath('main.nim');
  context.renderPanel = () => assert.fail('Toggling must preserve the current view');
  for (const enabled of [true, false]) {
    commands.get('ojRunner.toggleNimRelease')();
    assert.equal(context.testState.nimReleaseEnabled, enabled);
    assert.equal(context.loadProblemOptions(context.testState.target).nimReleaseEnabled, enabled);
    assert.equal(messages.at(-1).command, 'updateNimRelease');
    assert.equal(messages.at(-1).enabled, enabled);
  }
  context.testState.target.filePath = fixturePath('main.py');
  commands.get('ojRunner.toggleNimRelease')();
  assert.equal(messages.length, 2);
  assert.equal(context.testState.nimReleaseEnabled, false);
});

test('C++ fast mode option persists and invalidates existing builds in both directions', (t) => {
  const { context } = loadRunner();
  context.activate({ subscriptions: [], workspaceState: memoryMemento() });
  const directory = fs.mkdtempSync(fixturePath('oj-cpp-fast-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'main.cpp');
  fs.writeFileSync(filePath, 'int main() {}\n');
  context.getCompileCacheDir = () => path.join(directory, 'build');
  context.testState.target = { filePath, rootDir: directory };
  assert.equal(context.loadProblemOptions(context.testState.target).cppFastEnabled, false);

  for (const enabled of [false, true, false]) {
    context.updateOjOptions({ cppFastEnabled: enabled });
    assert.equal(context.loadProblemOptions(context.testState.target).cppFastEnabled, enabled);
    const plan = context.buildExecutionPlan(filePath);
    assert.equal(plan.compileCommand.includes("'-O2'"), enabled);
    assert.equal(plan.compileCommand.includes("'-DONLINE_JUDGE'"), enabled);
    assert.equal(plan.compileCommand.includes("'-DATCODER'"), enabled);
    assert.equal(plan.compileCommand.includes("'-fsanitize=undefined'"), !enabled);
    assert.equal(plan.compileCommand.includes("'-DLOCAL_TEST'"), !enabled);
    assert.equal(plan.compileCommand.includes("'-D_GLIBCXX_DEBUG'"), !enabled);
    assert.equal(plan.cacheHit, false);
    fs.writeFileSync(path.join(directory, 'build', process.platform === 'win32' ? 'main.exe' : 'main'), 'compiled');
    context.writeJsonFile(plan.metaPath, plan.signature);
    assert.equal(context.buildExecutionPlan(filePath).cacheHit, true);
  }
  context.updateOjOptions({ cppFastEnabled: true });
  assert.doesNotMatch(context.getCompileCommand(fixturePath('main.nim'), 'nim', fixturePath('main')), /-O2|ONLINE_JUDGE/);
  context.ensureTestWatcher = () => {};
  context.setPanelTarget({ filePath: path.join(directory, 'other.cpp'), rootDir: directory }, false);
  assert.equal(context.testState.cppFastEnabled, false);
  context.setPanelTarget({ filePath, rootDir: directory }, false);
  assert.equal(context.testState.cppFastEnabled, true);
});

test('C++ fast mode shortcut toggles and saves the option while updating the checkbox', () => {
  const { context, commands, messages } = loadRunner();
  context.activate({ subscriptions: [], workspaceState: memoryMemento() });
  context.testState.target.filePath = fixturePath('main.cpp');
  context.renderPanel = () => assert.fail('Toggling must preserve the current view');
  for (const enabled of [true, false]) {
    commands.get('ojRunner.toggleCppFast')();
    assert.equal(context.testState.cppFastEnabled, enabled);
    assert.equal(context.loadProblemOptions(context.testState.target).cppFastEnabled, enabled);
    assert.equal(messages.at(-1).command, 'updateCppFast');
    assert.equal(messages.at(-1).enabled, enabled);
  }
  context.testState.target.filePath = fixturePath('main.py');
  commands.get('ojRunner.toggleCppFast')();
  assert.equal(messages.length, 2);
  assert.equal(context.testState.cppFastEnabled, false);
});
