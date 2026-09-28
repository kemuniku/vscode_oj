'use strict';

const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');
const { getCppIncludeFlags } = require('./cpp-includes');
const { TerminalSession } = require('./terminal-session');
const { TerminalHistory, maxHistoryFiles } = require('./terminal-history');

let panelState;
let currentRun;
let currentRunId = 0;
let extensionContext;
let testWatcher;
let currentRunCleanup;
let outputUpdateTimer;
let liveResultsTimer;
let caseTerminal;
let randomTestTerminal;
const runTerminals = new Map();
let terminalViewId = 0;
let terminalRequestId = 0;
let terminalHistory;
const maxCachedOutputBytes = 2 * 1024 * 1024;
const maxDisplayedOutputBytes = 32 * 1024;
const maxCasePreviewBytes = 4 * 1024;
const outputUpdateIntervalMs = 100;
const liveResultsIntervalMs = 1000;
const maxEditableCaseBytes = 1024 * 1024;

function activate(context) {
  extensionContext = context;
  terminalHistory = new TerminalHistory(context.workspaceState);
  context.subscriptions.push(
    vscode.commands.registerCommand('ojRunner.openPanel', () => openPanel(context)),
    vscode.commands.registerCommand('ojRunner.runTests', () => runTestsFromCommand(context)),
    vscode.commands.registerCommand('ojRunner.runRandomTests', () => openRandomTestPanel(context)),
    vscode.commands.registerCommand('ojRunner.showTests', () => showPanelMode(context, 'tests')),
    vscode.commands.registerCommand('ojRunner.showRandom', () => showPanelMode(context, 'random')),
    vscode.commands.registerCommand('ojRunner.showRun', () => showPanelMode(context, 'run')),
    vscode.commands.registerCommand('ojRunner.toggleNimRelease', () => toggleNimRelease(context)),
    vscode.commands.registerCommand('ojRunner.toggleCppFast', () => toggleCppFast(context)),
    vscode.commands.registerCommand('ojRunner.refresh', () => refreshPanel()),
    vscode.window.onDidChangeActiveTextEditor((editor) => syncPanelToEditor(editor)),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('ojRunner.terminalIdleTimeoutMinutes')) {
        for (const terminal of runTerminals.values()) {
          terminal.idleTimeoutMs = getTerminalIdleTimeoutMs();
          terminal.scheduleIdleStop();
        }
      }
    }),
    vscode.window.onDidCloseTerminal((terminal) => {
      if (terminal === caseTerminal) {
        caseTerminal = undefined;
      }
      if (terminal === randomTestTerminal) {
        randomTestTerminal = undefined;
      }
    })
  );
}

function deactivate() {
  const saved = disposeRunTerminals();
  if (currentRun) {
    currentRun.kill();
  }
  return saved;
}

function openPanel(context) {
  const target = resolveTarget();
  if (!target) {
    vscode.window.showWarningMessage('Open a file inside an oj workspace first.');
    return;
  }

  if (panelState && panelState.panel) {
    panelState.panel.reveal(vscode.ViewColumn.Beside);
  } else {
    const panel = vscode.window.createWebviewPanel(
      'ojRunner',
      'OJ Runner',
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true
      }
    );

    panel.webview.onDidReceiveMessage(async (message) => {
      if (!message || !message.command) {
        return;
      }
      if (message.command === 'refresh') {
        updateOjOptions(message);
        refreshPanel();
      }
      if (message.command === 'run') {
        updateOjOptions(message);
        await runTests(context);
      }
      if (message.command === 'runRandomTests') {
        await runRandomTestsFromCommand(message);
      }
      if (message.command === 'setRandomSelection') {
        updateRandomSelection(message);
      }
      if (message.command === 'openRunTerminal') {
        openRunTerminal();
      }
      if (message.command === 'terminalReady' || message.command === 'terminalInput' || message.command === 'terminalResize' || message.command === 'terminalPasteRequest') {
        await handleTerminalMessage(message);
      }
      if (message.command === 'stopTerminal') {
        const terminal = getRunTerminal();
        if (terminal) terminal.write('\x03');
      }
      if (message.command === 'runFile') {
        await runFileInTerminal();
      }
      if (message.command === 'showRunView') {
        setPanelMode('run');
        updateRandomSelection(message);
        renderPanel();
      }
      if (message.command === 'showRandomView') {
        setPanelMode('random');
        updateRandomSelection(message);
        renderPanel();
      }
      if (message.command === 'showTestView') {
        setPanelMode('tests');
        updateRandomSelection(message);
        renderPanel();
      }
      if (message.command === 'stop') {
        stopRun();
      }
      if (message.command === 'setOjOptions') {
        updateOjOptions(message);
      }
      if (message.command === 'runCase') {
        if (message.terminal === true) {
          await runCaseInTerminal(message.caseName);
        } else {
          await runCaseInOutput(message.caseName);
        }
      }
      if (message.command === 'requestEditCase') {
        openCaseEditor(message.caseName);
      }
      if (message.command === 'requestAddCase') {
        openCaseEditor();
      }
      if (message.command === 'saveCase') {
        saveCaseFromMessage(message);
      }
      if (message.command === 'requestDeleteCase') {
        await confirmAndDeleteCase(message.caseName);
      }
      if (message.command === 'openLocation') {
        openLocation(message.filePath, message.line);
      }
    }, undefined, context.subscriptions);

    panel.onDidChangeViewState(() => syncTerminalActivity(), undefined, context.subscriptions);
    panel.onDidDispose(() => {
      disposeRunTerminals();
      disposeTestWatcher();
      if (outputUpdateTimer) {
        clearTimeout(outputUpdateTimer);
        outputUpdateTimer = undefined;
      }
      clearLiveResultsTimer();
      panelState = undefined;
    }, undefined, context.subscriptions);

    panelState = {
      panel,
      target: undefined,
      output: '',
      status: 'idle',
      errorJudgeEnabled: false,
      errorTolerance: '1e-6',
      ignoreSpacesEnabled: false,
      nimReleaseEnabled: false,
      cppFastEnabled: false,
      tleLimit: '2',
      mleLimit: '1024',
      excludedTestCases: [],
      randomActual: '',
      randomExpected: '',
      randomExpectedEnabled: true,
      randomGenerator: '',
      viewMode: 'tests',
      focusOutput: false
    };
  }

  setPanelTarget(target, false);
  panelState.output = panelState.output || '';
  if (currentRun) {
    panelState.status = 'running';
  }
  renderPanel();
}

function refreshPanel() {
  if (!panelState) {
    return;
  }
  const target = resolveTarget();
  if (target && isRunnableFile(target.filePath)) {
    setPanelTarget(target, false);
  }
  renderPanel();
}

function syncPanelToEditor(editor) {
  if (!panelState || currentRun || !editor || editor.document.uri.scheme !== 'file') {
    return;
  }

  const target = resolveTarget(editor);
  if (!target || !isRunnableFile(target.filePath) || samePath(target.filePath, panelState.target.filePath)) {
    return;
  }

  setPanelTarget(target, false);
  renderPanel();
}

async function runCaseInOutput(caseName) {
  const resolved = await resolveRunnableCase(caseName);
  if (!resolved) {
    return;
  }

  const { target, plan, testCase } = resolved;
  stopRun();
  const runId = beginRun('');
  const quietOutput = true;
  compileIfNeeded(plan, target, runId, () => {
    const run = createCaseRun(plan.runCommand, testCase.inputPath);
    spawnManagedRun(run, target, runId, 'case', { quietOutput });
  }, { quietOutput });
}

async function runCaseInTerminal(caseName) {
  const resolved = await resolveRunnableCase(caseName);
  if (!resolved) {
    return;
  }

  const { target, plan, testCase } = resolved;
  const terminal = getCaseTerminal(target);
  terminal.show();
  terminal.sendText(buildTerminalCaseCommand(plan, target, testCase));
}

function getCaseTerminal(target) {
  if (!caseTerminal) {
    caseTerminal = vscode.window.createTerminal({
      name: 'OJ Runner',
      cwd: target.rootDir
    });
  }

  return caseTerminal;
}

function getRunTerminal() {
  return panelState && panelState.target && runTerminals.get(path.resolve(panelState.target.filePath));
}

function getTerminalIdleTimeoutMs() {
  const minutes = getConfig('terminalIdleTimeoutMinutes');
  return (typeof minutes === 'number' && Number.isFinite(minutes) ? Math.max(0, Math.min(1440, minutes)) : 10) * 60 * 1000;
}

function syncTerminalActivity() {
  const visible = panelState && panelState.panel.visible !== false && panelState.viewMode === 'run'
    ? getRunTerminal() : undefined;
  for (const terminal of runTerminals.values()) terminal.setActive(terminal === visible);
}

function persistTerminalHistory(sessions) {
  if (!terminalHistory) return;
  return Promise.resolve(terminalHistory.save(sessions)).catch((error) => {
    vscode.window.showWarningMessage(`Unable to save terminal history: ${error.message}`);
  });
}

function pruneStoppedTerminals() {
  const stopped = Array.from(runTerminals.values()).filter((terminal) => !terminal.running)
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  for (const terminal of stopped.slice(maxHistoryFiles)) {
    terminal.dispose();
    runTerminals.delete(terminal.filePath);
  }
}

function postTerminalMessage(message) {
  if (panelState && panelState.terminalReady && panelState.viewMode === 'run') {
    panelState.panel.webview.postMessage({ ...message, viewId: panelState.terminalViewId });
  }
}

function resetTerminalView(terminal, focus = false) {
  // Flush pending output before replaying history to avoid displaying it twice.
  terminal.flush();
  postTerminalMessage({
    command: 'terminalReset', sessionId: terminal.id,
    data: terminal.history, running: terminal.running, focus
  });
}

function openRunTerminal(command, filePath = panelState && panelState.target && panelState.target.filePath) {
  if (!filePath || !panelState) return;
  terminalRequestId++;
  if (process.platform === 'win32') {
    postTerminalMessage({ command: 'terminalUnavailable', data: 'The embedded terminal requires Linux/macOS and Python 3. In WSL, open the workspace using the WSL extension.' });
    return;
  }
  filePath = path.resolve(filePath);
  const previous = runTerminals.get(filePath);
  if (previous) previous.dispose();
  const shell = getConfig('shellPath') || process.env.SHELL || '/bin/bash';
  const args = command ? ['-lc', withShellInit(command, shell)] : ['-i'];
  const terminal = new TerminalSession({
    filePath, shell, args,
    idleTimeoutMs: getTerminalIdleTimeoutMs(),
    cols: panelState.terminalCols || 80,
    rows: panelState.terminalRows || 24,
    onUpdate: (session, data, reset) => {
      if (runTerminals.get(session.filePath) !== session) return;
      if (!session.running) {
        persistTerminalHistory([session]);
        pruneStoppedTerminals();
      }
      if (getRunTerminal() !== session) return;
      postTerminalMessage({
        command: reset ? 'terminalReset' : 'terminalData', sessionId: session.id,
        data: reset ? session.history : data, running: session.running
      });
    }
  });
  runTerminals.set(filePath, terminal);
  syncTerminalActivity();
  resetTerminalView(terminal, true);
  return terminal;
}

function handleTerminalMessage(message) {
  if (!panelState || panelState.viewMode !== 'run' || message.viewId !== panelState.terminalViewId) return;
  if (message.command === 'terminalReady') {
    panelState.terminalReady = true;
    const focus = panelState.terminalFocusViewId === message.viewId;
    panelState.terminalFocusViewId = undefined;
    panelState.terminalCols = Number.isInteger(message.cols) ? Math.max(2, Math.min(message.cols, 500)) : 80;
    panelState.terminalRows = Number.isInteger(message.rows) ? Math.max(1, Math.min(message.rows, 300)) : 24;
    let terminal = getRunTerminal();
    if (!terminal && terminalHistory) {
      const filePath = path.resolve(panelState.target.filePath);
      const saved = terminalHistory.get(filePath);
      if (saved) {
        terminal = new TerminalSession({ filePath, history: saved.history, historyOnly: true, onUpdate() {} });
        runTerminals.set(filePath, terminal);
        pruneStoppedTerminals();
      }
    }
    if (terminal) {
      syncTerminalActivity();
      terminal.resize(panelState.terminalCols, panelState.terminalRows);
      resetTerminalView(terminal, focus);
    } else {
      openRunTerminal();
    }
    return;
  }
  const terminal = getRunTerminal();
  if (!terminal || terminal.id !== message.sessionId) return;
  if (message.command === 'terminalPasteRequest') return pasteIntoRunTerminal(terminal, message.viewId);
  if (message.command === 'terminalInput') terminal.write(message.data);
  if (message.command === 'terminalResize') {
    terminal.resize(message.cols, message.rows);
  }
}

async function pasteIntoRunTerminal(terminal, viewId) {
  if (!terminal.running) return;
  const state = panelState;
  try {
    const data = await vscode.env.clipboard.readText();
    // Clipboard access may finish after the user changes files or reruns.
    if (panelState !== state || panelState.terminalViewId !== viewId || getRunTerminal() !== terminal || !terminal.running) return;
    postTerminalMessage({ command: 'terminalPaste', sessionId: terminal.id, data });
  } catch (error) {
    vscode.window.showWarningMessage(`Unable to paste into the terminal: ${error.message}`);
  }
}

function disposeRunTerminals() {
  terminalRequestId++;
  const saved = persistTerminalHistory(Array.from(runTerminals.values()));
  for (const terminal of runTerminals.values()) terminal.dispose();
  runTerminals.clear();
  return saved;
}

async function runFileInTerminal() {
  const target = panelState && panelState.target;
  const runPanel = panelState;
  const requestId = ++terminalRequestId;
  if (!target || !(await ensureFileSaved(target.filePath))) {
    return;
  }
  if (panelState !== runPanel || panelState.target !== target || requestId !== terminalRequestId) return;
  const plan = buildExecutionPlan(target.filePath);
  if (!plan) {
    vscode.window.showWarningMessage('No ojRunner.commandTemplates entry exists for this file type.');
    return;
  }
  const command = plan.compileCommand && !plan.cacheHit
    ? `${plan.compileCommand} && ${plan.runCommand}`
    : plan.runCommand;
  openRunTerminal(command, target.filePath);
}

async function resolveRunnableCase(caseName) {
  if (!panelState || !panelState.target) {
    vscode.window.showWarningMessage('Open the OJ Runner panel for a source file first.');
    return undefined;
  }

  const target = panelState.target;
  if (!(await ensureFileSaved(target.filePath))) {
    return undefined;
  }
  const plan = buildExecutionPlan(target.filePath);
  if (!plan) {
    vscode.window.showWarningMessage('No ojRunner.commandTemplates entry exists for this file type.');
    return undefined;
  }

  const testCase = readCases(target.testDir).find((item) => item.name === caseName);
  if (!testCase) {
    vscode.window.showWarningMessage(`Test case not found: ${caseName}`);
    return undefined;
  }

  return { target, plan, testCase };
}

function buildTerminalCaseCommand(plan, target, testCase) {
  const caseCommand = `${plan.runCommand} < ${shellQuote(testCase.inputPath)}`;
  const runCommand = plan.compileCommand && !plan.cacheHit
    ? `${plan.compileCommand} && ${caseCommand}`
    : caseCommand;
  return `cd ${shellQuote(target.rootDir)} && ${runCommand}`;
}

function beginRun(initialOutput) {
  panelState.rawOutput = initialOutput;
  panelState.output = formatDisplayedOutput(panelState.rawOutput);
  panelState.actualOutputs = {};
  panelState.status = 'running';
  panelState.focusOutput = false;
  flushPanelOutput();
  return ++currentRunId;
}

function spawnManagedRun(run, target, runId, label, options = {}) {
  if (runId !== currentRunId) {
    return;
  }

  if (!options.quietOutput) {
    appendOutput(`$ ${run.displayCommand}\n`);
  }

  const child = cp.spawn(run.executable, run.args, {
    cwd: target.rootDir,
    shell: run.shell === true,
    env: process.env,
    detached: process.platform !== 'win32'
  });
  currentRun = child;
  panelState.liveResults = true;
  scheduleLiveResultsUpdate();

  child.stdout.on('data', (chunk) => appendOutput(chunk.toString()));
  child.stderr.on('data', (chunk) => appendOutput(chunk.toString()));
  child.on('error', (error) => {
    if (runId !== currentRunId) {
      return;
    }
    appendOutput(`\nFailed to run ${label}: ${error.message}\n`);
    finishRun('failed');
  });
  child.on('close', (code) => {
    if (runId !== currentRunId) {
      return;
    }
    if (!options.quietOutput) {
      appendOutput(`\n${label} exited with code ${code}\n`);
    }
    finishRun(code === 0 ? 'passed' : 'failed');
  });
}

function openLocation(filePath, line) {
  if (typeof filePath !== 'string' || !filePath) {
    return;
  }

  const lineNumber = Number(line);
  const selectionLine = Number.isFinite(lineNumber) && lineNumber > 0 ? lineNumber - 1 : 0;
  const position = new vscode.Position(selectionLine, 0);
  const uri = vscode.Uri.file(filePath);
  const existingEditor = vscode.window.visibleTextEditors.find((editor) =>
    editor.document.uri.scheme === 'file' && samePath(editor.document.uri.fsPath, filePath)
  );

  vscode.window.showTextDocument(uri, {
    viewColumn: existingEditor ? existingEditor.viewColumn : getPreferredSourceColumn(),
    selection: new vscode.Range(position, position),
    preview: true
  });
}

function getPreferredSourceColumn() {
  if (!panelState || !panelState.panel || !panelState.panel.viewColumn) {
    return vscode.ViewColumn.One;
  }

  if (panelState.panel.viewColumn === vscode.ViewColumn.One) {
    return vscode.ViewColumn.One;
  }

  return panelState.panel.viewColumn - 1;
}

async function runTestsFromCommand(context) {
  if (!panelState) {
    openPanel(context);
  }
  await runTests(context);
}

function toggleNimRelease(context) {
  const target = resolveTarget() || (panelState && panelState.target);
  if (!target || path.extname(target.filePath) !== '.nim') return;
  if (!panelState) openPanel(context);
  if (!panelState) return;
  // Do not switch the source of an in-progress run.
  if (!samePath(target.filePath, panelState.target.filePath)) {
    if (currentRun) return;
    setPanelTarget(target, false);
    renderPanel();
  }
  updateOjOptions({ nimReleaseEnabled: !panelState.nimReleaseEnabled });
  panelState.panel.webview.postMessage({
    command: 'updateNimRelease',
    enabled: panelState.nimReleaseEnabled
  });
}

function toggleCppFast(context) {
  const target = resolveTarget() || (panelState && panelState.target);
  if (!target || !['.cpp', '.cxx', '.cc'].includes(path.extname(target.filePath))) return;
  if (!panelState) openPanel(context);
  if (!panelState) return;
  // Do not switch the source of an in-progress run.
  if (!samePath(target.filePath, panelState.target.filePath)) {
    if (currentRun) return;
    setPanelTarget(target, false);
    renderPanel();
  }
  updateOjOptions({ cppFastEnabled: !panelState.cppFastEnabled });
  panelState.panel.webview.postMessage({
    command: 'updateCppFast',
    enabled: panelState.cppFastEnabled
  });
}

function openRandomTestPanel(context) {
  showPanelMode(context, 'random');
}

function showPanelMode(context, mode) {
  if (!panelState) {
    openPanel(context);
  }
  if (!panelState) {
    return;
  }
  const target = resolveTarget();
  const targetChanged = !currentRun && target && isRunnableFile(target.filePath) &&
    !samePath(target.filePath, panelState.target.filePath);
  if (targetChanged) setPanelTarget(target, false);
  const modeChanged = panelState.viewMode !== mode;
  setPanelMode(mode);
  panelState.panel.reveal(panelState.panel.viewColumn, false);
  if (targetChanged || modeChanged) renderPanel();
  if (mode === 'run') {
    if (panelState.terminalReady) {
      postTerminalMessage({ command: 'terminalFocus' });
    } else {
      // A newly rendered terminal must finish mounting before it can take focus.
      panelState.terminalFocusViewId = panelState.terminalViewId;
    }
  }
}

async function runRandomTestsFromCommand(message) {
  const selected = getRandomSelectionFromMessage(message);
  if (!selected || !selected.actual || !selected.generator || (selected.expectedEnabled && !selected.expected)) {
    vscode.window.showWarningMessage('Select actual, generator, and expected files for random testing. Expected can be disabled for RE search.');
    return;
  }

  const files = selected.expectedEnabled
    ? [selected.actual, selected.expected, selected.generator]
    : [selected.actual, selected.generator];
  for (const filePath of files) {
    if (!(await ensureFileSaved(filePath))) {
      return;
    }
  }

  const actualPlan = buildExecutionPlan(selected.actual);
  const expectedPlan = selected.expectedEnabled ? buildExecutionPlan(selected.expected) : undefined;
  const generatorPlan = buildExecutionPlan(selected.generator);
  if (!actualPlan || (selected.expectedEnabled && !expectedPlan) || !generatorPlan) {
    vscode.window.showWarningMessage('No ojRunner.commandTemplates entry exists for one of the selected file types.');
    return;
  }

  const rootDir = getRandomTestRootDir(selected.actual);
  const command = buildRandomTestTerminalCommand(actualPlan, expectedPlan, generatorPlan, rootDir);
  const terminal = getRandomTestTerminal(rootDir);
  terminal.show();
  terminal.sendText(command);
}

function getRandomSelectionFromMessage(message) {
  updateRandomSelection(message);
  return {
    actual: panelState && panelState.randomActual,
    expected: panelState && panelState.randomExpected,
    expectedEnabled: !panelState || panelState.randomExpectedEnabled !== false,
    generator: panelState && panelState.randomGenerator
  };
}

function updateRandomSelection(message) {
  if (!panelState || !message) {
    return;
  }
  if (typeof message.actual === 'string') {
    panelState.randomActual = message.actual;
  }
  if (typeof message.expected === 'string') {
    panelState.randomExpected = message.expected;
  }
  if (typeof message.expectedEnabled === 'boolean') {
    panelState.randomExpectedEnabled = message.expectedEnabled;
  }
  if (typeof message.generator === 'string') {
    panelState.randomGenerator = message.generator;
  }
}

function getRandomTestRootDir(actualFilePath) {
  const workspaceRoot = getWorkspaceRootForFile(actualFilePath);
  return findOjRoot(path.dirname(actualFilePath), workspaceRoot) || workspaceRoot;
}

function getWorkspaceRootForFile(filePath) {
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
  return workspaceFolder ? workspaceFolder.uri.fsPath : path.dirname(filePath);
}

function getRandomTestTerminal(rootDir) {
  if (!randomTestTerminal) {
    randomTestTerminal = vscode.window.createTerminal({
      name: 'OJ Random Test',
      cwd: rootDir
    });
  }

  return randomTestTerminal;
}

function buildRandomTestTerminalCommand(actualPlan, expectedPlan, generatorPlan, rootDir) {
  const compileCommands = [actualPlan, expectedPlan, generatorPlan]
    .filter(Boolean)
    .filter((plan) => plan.compileCommand && !plan.cacheHit)
    .map((plan) => plan.compileCommand);
  const ojArgs = [
    shellQuote(getConfig('ojExecutable')),
    'g/i',
    '--hack-actual',
    shellQuote(actualPlan.runCommand)
  ];
  if (expectedPlan) {
    ojArgs.push('--hack-expected', shellQuote(expectedPlan.runCommand));
  }
  ojArgs.push(shellQuote(generatorPlan.runCommand));
  const ojCommand = ojArgs.join(' ');
  const commands = compileCommands.concat(ojCommand);
  return `cd ${shellQuote(rootDir)} && ${commands.join(' && ')}`;
}

async function runTests(context) {
  const target = resolveTarget() || (panelState && panelState.target);
  if (!target) {
    vscode.window.showWarningMessage('Open a source file inside an oj workspace first.');
    return;
  }

  if (!(await ensureFileSaved(target.filePath))) {
    return;
  }

  const plan = buildExecutionPlan(target.filePath);
  if (!plan) {
    vscode.window.showWarningMessage('No ojRunner.commandTemplates entry exists for this file type.');
    return;
  }

  stopRun();
  if (!panelState) {
    openPanel(context);
  }

  const targetChanged = !samePath(panelState.target.filePath, target.filePath);
  setPanelTarget(target, false);
  const modeChanged = panelState.viewMode !== 'tests';
  setPanelMode('tests');
  if (targetChanged || modeChanged) {
    renderPanel();
  }
  const options = getOjOptions();
  if (options.errorJudgeEnabled && !options.errorTolerance) {
    vscode.window.showWarningMessage('Enter an error tolerance for oj t -e.');
    return;
  }
  if (!options.tleLimit || !options.mleLimit) {
    vscode.window.showWarningMessage('Enter TLE and MLE limits.');
    return;
  }

  const cases = readCases(target.testDir);
  const selectedCases = cases.filter((testCase) => !options.excludedTestCases.includes(testCase.name));
  if (selectedCases.length === 0) {
    vscode.window.showWarningMessage('Select at least one test case to run.');
    return;
  }

  panelState.panel.reveal(panelState.panel.viewColumn, false);
  const selectedTestDir = prepareSelectedTestDir(target, cases, selectedCases);
  const ojLogFile = path.join(
    os.tmpdir(),
    `oj-runner-${process.pid}-${crypto.randomBytes(8).toString('hex')}.json`
  );
  currentRunCleanup = () => {
    if (selectedTestDir.cleanup) {
      selectedTestDir.cleanup();
    }
    fs.rmSync(ojLogFile, { force: true });
  };
  const runId = beginRun('');
  compileIfNeeded(plan, target, runId, () => {
    const run = createOjRun(plan.runCommand, options, selectedTestDir.testDir, ojLogFile);
    spawnOjRun(run, target, runId);
  });
}

function spawnOjRun(run, target, runId) {
  if (runId !== currentRunId) {
    return;
  }

  appendOutput(`$ ${run.displayCommand}\n`);
  const child = cp.spawn(run.executable, run.args, {
    cwd: target.rootDir,
    shell: false,
    env: process.env,
    detached: process.platform !== 'win32'
  });
  currentRun = child;
  panelState.liveResults = true;
  scheduleLiveResultsUpdate();

  child.stdout.on('data', (chunk) => appendOutput(chunk.toString()));
  child.stderr.on('data', (chunk) => appendOutput(chunk.toString()));
  child.on('error', (error) => {
    if (runId !== currentRunId) {
      return;
    }
    appendOutput(`\nFailed to start oj: ${error.message}\n`);
    appendOutput('Check that online-judge-tools is installed, or set ojRunner.ojExecutable to the full path of oj.\n');
    cleanupRunArtifacts();
    panelState.liveResults = false;
    clearLiveResultsTimer();
    finishRun('failed');
  });
  child.on('close', (code) => {
    if (runId !== currentRunId) {
      return;
    }
    appendOutput(`\noj exited with code ${code}\n`);
    panelState.actualOutputs = readOjActualOutputs(run.logFile);
    cleanupRunArtifacts();
    panelState.liveResults = false;
    clearLiveResultsTimer();
    finishRun(code === 0 ? 'passed' : 'failed');
  });
}

function createOjRun(command, options, testDir, logFile) {
  const ojExecutable = getConfig('ojExecutable');
  const ojArgs = ['t', '--tle', options.tleLimit, '--mle', options.mleLimit, '--print-memory'];
  if (options && options.ignoreSpacesEnabled) {
    ojArgs.push('-S');
  }
  if (options && options.errorJudgeEnabled) {
    ojArgs.push('-e', options.errorTolerance);
  }
  if (testDir) {
    ojArgs.push('-d', testDir);
  }
  if (logFile) {
    ojArgs.push('--log-file', logFile);
  }
  ojArgs.push('-c', command);

  const runThroughShell = getConfig('runThroughShell') !== false && getConfig('runThroughLoginShell') !== false;
  if (process.platform !== 'win32' && runThroughShell) {
    const shellConfig = getShellConfig();
    const quotedOjArgs = ojArgs.map(shellQuote).join(' ');
    const displayCommand = [ojExecutable].concat(ojArgs).map(shellQuote).join(' ');
    const shellOjPath = resolveShellExecutableExpression(ojExecutable);
    const shellCommand = withShellInit(
      `OJ_RUNNER_OJ=${shellOjPath}; ` +
      `if [ -z "$OJ_RUNNER_OJ" ] && [ -x "$HOME/.local/bin/${ojExecutable}" ]; then OJ_RUNNER_OJ="$HOME/.local/bin/${ojExecutable}"; fi; ` +
      `if [ -z "$OJ_RUNNER_OJ" ] && [ -x "$HOME/bin/${ojExecutable}" ]; then OJ_RUNNER_OJ="$HOME/bin/${ojExecutable}"; fi; ` +
      `if [ -z "$OJ_RUNNER_OJ" ]; then echo "oj: command not found" >&2; exit 127; fi; ` +
      `if command -v stdbuf >/dev/null 2>&1; then PYTHONUNBUFFERED=1 stdbuf -oL -eL "$OJ_RUNNER_OJ" ${quotedOjArgs}; else PYTHONUNBUFFERED=1 "$OJ_RUNNER_OJ" ${quotedOjArgs}; fi`,
      shellConfig.shellPath
    );
    return {
      executable: shellConfig.shellPath,
      args: shellConfig.shellArgs.concat(shellCommand),
      displayCommand: `${displayCommand}  # via ${shellConfig.shellPath} ${shellConfig.shellArgs.join(' ')}`,
      logFile
    };
  }

  return {
    executable: ojExecutable,
    args: ojArgs,
    displayCommand: [ojExecutable].concat(ojArgs).join(' '),
    logFile
  };
}

function buildExecutionPlan(filePath) {
  const ext = path.extname(filePath).replace(/^\./, '');
  if (ext === 'nim' || ext === 'cpp' || ext === 'cxx' || ext === 'cc') {
    return buildCompiledExecutionPlan(filePath, ext);
  }

  const command = buildRunCommand(filePath);
  return command ? { runCommand: command, cacheHit: true } : undefined;
}

function buildCompiledExecutionPlan(filePath, ext) {
  const stat = fs.statSync(filePath);
  const cacheDir = getCompileCacheDir(filePath);
  fs.mkdirSync(cacheDir, { recursive: true });

  const exePath = path.join(cacheDir, process.platform === 'win32' ? 'main.exe' : 'main');
  const metaPath = path.join(cacheDir, 'meta.json');
  const compileCommand = getCompileCommand(filePath, ext, exePath);
  const signature = {
    filePath: path.resolve(filePath),
    ext,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    compileCommand,
    version: 3
  };
  const previous = readJsonFile(metaPath);
  const cacheHit = fs.existsSync(exePath) && JSON.stringify(previous) === JSON.stringify(signature);

  return {
    runCommand: shellQuote(exePath),
    // Every execution path (Tests, Terminal, and Random) uses this command.
    // Invalidate before touching the executable; publish only after success.
    compileCommand: `rm -f ${shellQuote(metaPath)} && ${compileCommand} && printf '%s' ${shellQuote(JSON.stringify(signature))} > ${shellQuote(metaPath)}`,
    cacheHit,
    metaPath,
    signature
  };
}

function getCompileCommand(filePath, ext, exePath) {
  if (ext === 'nim') {
    const buildFlag = getOjOptions().nimReleaseEnabled ? '-d:release' : '-d:debug';
    return `nim cpp --hints:off ${buildFlag} --out:${shellQuote(exePath)} ${shellQuote(filePath)}`;
  }
  const baseFlags = getOjOptions().cppFastEnabled
    ? ['-std=gnu++2b', '-O2', '-DONLINE_JUDGE', '-DATCODER', '-Wall', '-Wextra',
      '-mtune=native', '-march=native', '-fconstexpr-depth=2147483647',
      '-fconstexpr-loop-limit=2147483647', '-fconstexpr-ops-limit=2147483647', '-I./']
    : ['-g', '-std=c++23', '-fsanitize=undefined', '-ftrapv', '-Wall', '-Wextra',
      '-DLOCAL_TEST', '-D_GLIBCXX_DEBUG', '-I./'];
  const flags = baseFlags
    .concat(getCppExtraCompileFlags(filePath), getCppIncludeFlags(vscode, filePath))
    .map(shellQuote)
    .join(' ');
  return `g++ ${flags} ${shellQuote(filePath)} -o ${shellQuote(exePath)}`;
}

function getCppExtraCompileFlags(filePath) {
  const flags = getConfig('cppExtraCompileFlags');
  if (!Array.isArray(flags)) {
    return [];
  }
  return flags
    .filter((flag) => typeof flag === 'string' && flag.length > 0)
    .map((flag) => expandTemplate(flag, filePath));
}

function getCompileCacheDir(filePath) {
  const hash = crypto.createHash('sha1').update(path.resolve(filePath)).digest('hex');
  return path.join(os.tmpdir(), 'oj-runner-builds', hash);
}

function compileIfNeeded(plan, target, runId, onReady, options = {}) {
  if (!plan.compileCommand || plan.cacheHit) {
    if (plan.compileCommand && !options.quietOutput) {
      appendOutput('[compile] cache hit\n');
    }
    onReady();
    return;
  }

  const run = createShellRun(plan.compileCommand);
  if (!options.quietOutput) {
    appendOutput(`$ ${run.displayCommand}\n`);
  }
  const child = cp.spawn(run.executable, run.args, {
    cwd: target.rootDir,
    shell: run.shell === true,
    env: process.env,
    detached: process.platform !== 'win32'
  });
  currentRun = child;

  child.stdout.on('data', (chunk) => appendOutput(chunk.toString()));
  child.stderr.on('data', (chunk) => appendOutput(chunk.toString()));
  child.on('error', (error) => {
    if (runId !== currentRunId) {
      return;
    }
    appendOutput(`\nFailed to compile: ${error.message}\n`);
    cleanupRunArtifacts();
    finishRun('failed');
  });
  child.on('close', (code) => {
    if (runId !== currentRunId) {
      return;
    }
    currentRun = undefined;
    if (code !== 0) {
      appendOutput(`\ncompile exited with code ${code}\n`);
      cleanupRunArtifacts();
      finishRun('failed');
      return;
    }
    if (!options.quietOutput) {
      appendOutput('\ncompile succeeded\n');
    }
    onReady();
  });
}

function createCaseRun(command, inputPath) {
  const caseCommand = `${command} < ${shellQuote(inputPath)}`;
  return createShellRun(caseCommand);
}

function createShellRun(command) {
  const runThroughShell = getConfig('runThroughShell') !== false && getConfig('runThroughLoginShell') !== false;
  if (process.platform !== 'win32' && runThroughShell) {
    const shellConfig = getShellConfig();
    return {
      executable: shellConfig.shellPath,
      args: shellConfig.shellArgs.concat(withShellInit(command, shellConfig.shellPath)),
      shell: false,
      displayCommand: `${command}  # via ${shellConfig.shellPath} ${shellConfig.shellArgs.join(' ')}`
    };
  }

  return {
    executable: command,
    args: [],
    shell: true,
    displayCommand: command
  };
}

function prepareSelectedTestDir(target, allCases, selectedCases) {
  if (selectedCases.length === allCases.length) {
    return {
      testDir: undefined,
      cleanup: undefined
    };
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oj-runner-'));
  for (const testCase of selectedCases) {
    fs.copyFileSync(testCase.inputPath, path.join(tempDir, testCase.inputName));
    if (testCase.outputPath) {
      fs.copyFileSync(testCase.outputPath, path.join(tempDir, testCase.outputName));
    }
  }

  return {
    testDir: tempDir,
    cleanup: () => fs.rmSync(tempDir, { recursive: true, force: true })
  };
}

function cleanupRunArtifacts() {
  if (currentRunCleanup) {
    currentRunCleanup();
    currentRunCleanup = undefined;
  }
}

async function ensureFileSaved(filePath) {
  const resolvedPath = path.resolve(filePath);
  let document = vscode.workspace.textDocuments.find((item) =>
    item.uri.scheme === 'file' && samePath(item.uri.fsPath, resolvedPath)
  );

  if (!document) {
    try {
      document = await vscode.workspace.openTextDocument(vscode.Uri.file(resolvedPath));
    } catch (_error) {
      return true;
    }
  }

  if (!document.isDirty) {
    return true;
  }

  const saved = await document.save();
  if (!saved) {
    vscode.window.showWarningMessage(`Save ${path.basename(filePath)} before running tests.`);
  }
  return saved;
}

function openCaseEditor(caseName) {
  if (!panelState || !panelState.panel || !panelState.target) {
    return;
  }

  if (!caseName) {
    panelState.panel.webview.postMessage({
      command: 'openCaseEditor',
      mode: 'add',
      caseName: '',
      input: '',
      output: ''
    });
    return;
  }

  const testCase = readCases(panelState.target.testDir).find((item) => item.name === caseName);
  if (!testCase) {
    vscode.window.showWarningMessage(`Test case not found: ${caseName}`);
    return;
  }

  try {
    panelState.panel.webview.postMessage({
      command: 'openCaseEditor',
      mode: 'edit',
      caseName: testCase.name,
      input: readFileForEditor(testCase.inputPath),
      output: testCase.outputPath ? readFileForEditor(testCase.outputPath) : ''
    });
  } catch (error) {
    vscode.window.showWarningMessage(error.message);
  }
}

function saveCaseFromMessage(message) {
  if (!panelState || !panelState.target) {
    return;
  }

  const mode = message.mode === 'edit' ? 'edit' : 'add';
  const originalName = typeof message.originalName === 'string' ? message.originalName.trim() : '';
  const requestedName = typeof message.caseName === 'string' ? message.caseName.trim() : '';
  const caseName = mode === 'edit' ? originalName : requestedName;
  const normalizedName = normalizeCaseName(caseName);
  if (!normalizedName) {
    vscode.window.showWarningMessage('Enter a valid test case name.');
    return;
  }

  const testDir = panelState.target.testDir;
  fs.mkdirSync(testDir, { recursive: true });
  fs.writeFileSync(path.join(testDir, `${normalizedName}.in`), typeof message.input === 'string' ? message.input : '', 'utf8');
  fs.writeFileSync(path.join(testDir, `${normalizedName}.out`), typeof message.output === 'string' ? message.output : '', 'utf8');
  refreshPanel();
}

async function confirmAndDeleteCase(caseName) {
  const confirmed = await vscode.window.showWarningMessage(
    `Delete ${caseName}.in and ${caseName}.out?`,
    { modal: true },
    'Delete'
  );
  if (confirmed !== 'Delete') {
    return;
  }
  deleteCase(caseName);
}

function deleteCase(caseName) {
  if (!panelState || !panelState.target) {
    return;
  }

  const normalizedName = normalizeCaseName(typeof caseName === 'string' ? caseName : '');
  if (!normalizedName) {
    vscode.window.showWarningMessage('Select a valid test case to delete.');
    return;
  }

  const testDir = panelState.target.testDir;
  fs.rmSync(path.join(testDir, `${normalizedName}.in`), { force: true });
  fs.rmSync(path.join(testDir, `${normalizedName}.out`), { force: true });
  refreshPanel();
}

function normalizeCaseName(name) {
  if (!name) {
    return '';
  }

  const trimmed = name.trim().replace(/\.(in|out)$/i, '');
  if (!trimmed || trimmed === '.' || trimmed === '..' || /[\\/]/.test(trimmed)) {
    return '';
  }
  return trimmed;
}

function readFileForEditor(filePath) {
  const stat = fs.statSync(filePath);
  if (stat.size > maxEditableCaseBytes) {
    throw new Error(`Open ${path.basename(filePath)} directly to edit it. Files larger than 1 MB are not edited in the OJ Runner panel.`);
  }
  return fs.readFileSync(filePath, 'utf8');
}

function getShellConfig() {
  const shellPath = getConfig('shellPath') || process.env.SHELL || '/bin/bash';
  const configuredShellArgs = getConfig('shellArgs');
  const shellArgs = Array.isArray(configuredShellArgs) && configuredShellArgs.length > 0
    ? configuredShellArgs
    : ['-lc'];
  return { shellPath, shellArgs };
}

function withShellInit(command, shellPath) {
  const shellName = path.basename(shellPath || '').toLowerCase();
  if (shellName === 'bash') {
    return `if [ -f ~/.bashrc ]; then . ~/.bashrc; fi; if [ -f ~/.bash_profile ]; then . ~/.bash_profile; elif [ -f ~/.profile ]; then . ~/.profile; fi; ${command}`;
  }
  if (shellName === 'zsh') {
    return `if [ -f ~/.zshrc ]; then . ~/.zshrc; fi; if [ -f ~/.zprofile ]; then . ~/.zprofile; fi; ${command}`;
  }
  return command;
}

function resolveShellExecutableExpression(executable) {
  if (!executable || /[\\/]/.test(executable)) {
    return shellQuote(executable);
  }

  const quotedName = shellQuote(executable);
  return `"$(command -v ${quotedName} 2>/dev/null || true)"`;
}

function updateOjOptions(message) {
  if (!panelState) {
    return;
  }
  if (typeof message.errorJudgeEnabled === 'boolean') {
    panelState.errorJudgeEnabled = message.errorJudgeEnabled;
  }
  if (typeof message.errorTolerance === 'string') {
    panelState.errorTolerance = message.errorTolerance.trim() || '1e-6';
  }
  if (typeof message.ignoreSpacesEnabled === 'boolean') {
    panelState.ignoreSpacesEnabled = message.ignoreSpacesEnabled;
  }
  if (typeof message.nimReleaseEnabled === 'boolean') {
    panelState.nimReleaseEnabled = message.nimReleaseEnabled;
  }
  if (typeof message.cppFastEnabled === 'boolean') {
    panelState.cppFastEnabled = message.cppFastEnabled;
  }
  if (typeof message.tleLimit === 'string') {
    panelState.tleLimit = message.tleLimit.trim() || '2';
  }
  if (typeof message.mleLimit === 'string') {
    panelState.mleLimit = message.mleLimit.trim() || '1024';
  }
  if (Array.isArray(message.excludedTestCases)) {
    panelState.excludedTestCases = message.excludedTestCases.filter((name) => typeof name === 'string');
  }
  saveProblemOptions(panelState.target, getOjOptions());
}

function getOjOptions() {
  return {
    errorJudgeEnabled: panelState ? panelState.errorJudgeEnabled === true : getConfig('errorJudgeEnabled') === true,
    errorTolerance: panelState ? panelState.errorTolerance || '1e-6' : getConfig('errorTolerance') || '1e-6',
    ignoreSpacesEnabled: panelState ? panelState.ignoreSpacesEnabled === true : getConfig('ignoreSpacesEnabled') === true,
    nimReleaseEnabled: panelState ? panelState.nimReleaseEnabled === true : false,
    cppFastEnabled: panelState ? panelState.cppFastEnabled === true : false,
    tleLimit: panelState ? panelState.tleLimit || '2' : getConfig('tleLimit') || '2',
    mleLimit: panelState ? panelState.mleLimit || '1024' : getConfig('mleLimit') || '1024',
    excludedTestCases: panelState ? panelState.excludedTestCases || [] : []
  };
}

function setPanelTarget(target, clearOutput) {
  if (!panelState) {
    return;
  }

  const changed = !panelState.target || !samePath(target.filePath, panelState.target.filePath);
  if (changed && panelState.target && !currentRun) {
    saveProblemResult(panelState.target, {
      output: panelState.output || '',
      status: panelState.status || 'idle'
    });
  }

  panelState.target = target;

  if (changed) {
    const options = loadProblemOptions(target);
    const result = loadProblemResult(target);
    panelState.viewMode = loadPanelMode(target);
    panelState.errorJudgeEnabled = options.errorJudgeEnabled;
    panelState.errorTolerance = options.errorTolerance;
    panelState.ignoreSpacesEnabled = options.ignoreSpacesEnabled;
    panelState.nimReleaseEnabled = options.nimReleaseEnabled;
    panelState.cppFastEnabled = options.cppFastEnabled;
    panelState.tleLimit = options.tleLimit;
    panelState.mleLimit = options.mleLimit;
    panelState.excludedTestCases = options.excludedTestCases;
    panelState.output = result.output;
    panelState.rawOutput = result.output;
    panelState.status = result.status;
    panelState.actualOutputs = result.actualOutputs;
  }

  ensureTestWatcher(target);

  if (!changed && clearOutput) {
    panelState.output = '';
    panelState.rawOutput = '';
    panelState.actualOutputs = {};
    panelState.status = 'idle';
  }
}

function panelModeKey(target) {
  return `ojRunner.panelMode:${path.resolve(target.filePath)}`;
}

function loadPanelMode(target) {
  const state = extensionContext && extensionContext.workspaceState;
  const mode = state && target ? state.get(panelModeKey(target)) : undefined;
  return mode === 'random' || mode === 'run' ? mode : 'tests';
}

function setPanelMode(mode) {
  if (!panelState || !['tests', 'random', 'run'].includes(mode)) {
    return;
  }
  panelState.viewMode = mode;
  const state = extensionContext && extensionContext.workspaceState;
  if (state && panelState.target) {
    state.update(panelModeKey(panelState.target), mode);
  }
}

function ensureTestWatcher(target) {
  if (!target || !extensionContext) {
    return;
  }

  if (panelState.testWatchDir && samePath(panelState.testWatchDir, target.testDir)) {
    return;
  }

  disposeTestWatcher();
  panelState.testWatchDir = target.testDir;

  const pattern = new vscode.RelativePattern(target.testDir, '*.{in,out}');
  testWatcher = vscode.workspace.createFileSystemWatcher(pattern);
  const refreshIfCurrent = (uri) => {
    if (!panelState || !panelState.target || !isInsideDir(uri.fsPath, panelState.target.testDir)) {
      return;
    }
    renderPanel();
  };

  testWatcher.onDidCreate(refreshIfCurrent, undefined, extensionContext.subscriptions);
  testWatcher.onDidChange(refreshIfCurrent, undefined, extensionContext.subscriptions);
  testWatcher.onDidDelete(refreshIfCurrent, undefined, extensionContext.subscriptions);
}

function disposeTestWatcher() {
  if (testWatcher) {
    testWatcher.dispose();
    testWatcher = undefined;
  }
  if (panelState) {
    panelState.testWatchDir = undefined;
  }
}

function loadProblemOptions(target) {
  const defaults = {
    errorJudgeEnabled: getConfig('errorJudgeEnabled') === true,
    errorTolerance: getConfig('errorTolerance') || '1e-6',
    ignoreSpacesEnabled: getConfig('ignoreSpacesEnabled') === true,
    nimReleaseEnabled: false,
    cppFastEnabled: false,
    tleLimit: getConfig('tleLimit') || '2',
    mleLimit: getConfig('mleLimit') || '1024',
    excludedTestCases: []
  };

  if (!extensionContext || !target) {
    return defaults;
  }

  const saved = extensionContext.workspaceState.get(problemOptionsKey(target));
  if (!saved || typeof saved !== 'object') {
    return defaults;
  }

  return {
    errorJudgeEnabled: typeof saved.errorJudgeEnabled === 'boolean' ? saved.errorJudgeEnabled : defaults.errorJudgeEnabled,
    errorTolerance: typeof saved.errorTolerance === 'string' && saved.errorTolerance ? saved.errorTolerance : defaults.errorTolerance,
    ignoreSpacesEnabled: typeof saved.ignoreSpacesEnabled === 'boolean' ? saved.ignoreSpacesEnabled : defaults.ignoreSpacesEnabled,
    nimReleaseEnabled: saved.nimReleaseEnabled === true,
    cppFastEnabled: saved.cppFastEnabled === true,
    tleLimit: typeof saved.tleLimit === 'string' && saved.tleLimit ? saved.tleLimit : defaults.tleLimit,
    mleLimit: typeof saved.mleLimit === 'string' && saved.mleLimit ? saved.mleLimit : defaults.mleLimit,
    excludedTestCases: Array.isArray(saved.excludedTestCases) ? saved.excludedTestCases.filter((name) => typeof name === 'string') : defaults.excludedTestCases
  };
}

function saveProblemOptions(target, options) {
  if (!extensionContext || !target) {
    return;
  }

  extensionContext.workspaceState.update(problemOptionsKey(target), {
    errorJudgeEnabled: options.errorJudgeEnabled === true,
    errorTolerance: options.errorTolerance || '1e-6',
    ignoreSpacesEnabled: options.ignoreSpacesEnabled === true,
    nimReleaseEnabled: options.nimReleaseEnabled === true,
    cppFastEnabled: options.cppFastEnabled === true,
    tleLimit: options.tleLimit || '2',
    mleLimit: options.mleLimit || '1024',
    excludedTestCases: options.excludedTestCases || []
  });
}

function problemOptionsKey(target) {
  return `ojRunner.problemOptions:${path.resolve(target.filePath)}`;
}

function loadProblemResult(target) {
  const defaults = {
    output: '',
    status: 'idle',
    actualOutputs: {}
  };

  if (!extensionContext || !target) {
    return defaults;
  }

  const saved = extensionContext.workspaceState.get(problemResultKey(target));
  if (!saved || typeof saved !== 'object') {
    return defaults;
  }

  return {
    output: typeof saved.output === 'string' ? saved.output : defaults.output,
    status: typeof saved.status === 'string' ? saved.status : defaults.status,
    actualOutputs: saved.actualOutputs && typeof saved.actualOutputs === 'object'
      ? saved.actualOutputs
      : defaults.actualOutputs
  };
}

function saveProblemResult(target, result) {
  if (!extensionContext || !target) {
    return;
  }

  extensionContext.workspaceState.update(problemResultKey(target), {
    output: trimCachedOutput(result.output || ''),
    status: result.status || 'idle',
    actualOutputs: result.actualOutputs || (panelState && panelState.actualOutputs) || {}
  });
}

function problemResultKey(target) {
  return `ojRunner.problemResult:${path.resolve(target.filePath)}`;
}

function trimCachedOutput(output) {
  const buffer = Buffer.from(String(output), 'utf8');
  if (buffer.length <= maxCachedOutputBytes) {
    return String(output);
  }

  return `... cached output truncated ...\n${buffer.slice(buffer.length - maxCachedOutputBytes).toString('utf8')}`;
}

function formatDisplayedOutput(output) {
  const value = String(output);
  const buffer = Buffer.from(value, 'utf8');
  if (buffer.length <= maxDisplayedOutputBytes) {
    return value;
  }

  const headBytes = maxDisplayedOutputBytes / 4;
  const tailBytes = maxDisplayedOutputBytes - headBytes;
  return [
    buffer.slice(0, headBytes).toString('utf8'),
    '\n... output truncated ...\n',
    buffer.slice(buffer.length - tailBytes).toString('utf8')
  ].join('');
}

function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_error) {
    return undefined;
  }
}

function readOjActualOutputs(logFile) {
  if (!logFile) {
    return {};
  }

  const history = readJsonFile(logFile);
  if (!Array.isArray(history)) {
    return {};
  }

  return Object.fromEntries(history.flatMap((result) => {
    const name = result && result.testcase && result.testcase.name;
    return typeof name === 'string' && typeof result.output === 'string'
      ? [[name, formatDisplayedOutput(result.output)]]
      : [];
  }));
}

function writeJsonFile(filePath, value) {
  fs.writeFileSync(filePath, JSON.stringify(value));
}

function stopRun() {
  if (currentRun) {
    killProcessTree(currentRun);
    cleanupRunArtifacts();
    clearLiveResultsTimer();
    currentRun = undefined;
    currentRunId++;
    if (panelState) {
      panelState.liveResults = false;
      panelState.status = 'stopped';
      appendOutput('\nStopped.\n');
      flushPanelOutput();
      saveProblemResult(panelState.target, {
        output: panelState.rawOutput || panelState.output || '',
        status: panelState.status
      });
    }
  }
}

function killProcessTree(child) {
  if (!child || !child.pid) {
    return;
  }

  if (process.platform === 'win32') {
    cp.spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']);
    return;
  }

  try {
    process.kill(-child.pid, 'SIGTERM');
    setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (_error) {
        // Ignore; the process may already be gone.
      }
    }, 500);
  } catch (_error) {
    try {
      child.kill('SIGTERM');
    } catch (_innerError) {
      // Ignore; the process may already be gone.
    }
  }
}

function finishRun(status) {
  currentRun = undefined;
  if (panelState) {
    panelState.status = status;
    flushPanelOutput();
    saveProblemResult(panelState.target, {
      output: panelState.rawOutput || panelState.output || '',
      status
    });
  }
}

function appendOutput(text) {
  if (!panelState) {
    return;
  }
  panelState.rawOutput = trimCachedOutput((panelState.rawOutput || '') + text);
  panelState.output = formatDisplayedOutput(panelState.rawOutput);
  schedulePanelOutputUpdate();
}

function schedulePanelOutputUpdate() {
  if (outputUpdateTimer) {
    return;
  }

  outputUpdateTimer = setTimeout(() => {
    outputUpdateTimer = undefined;
    updatePanelOutput();
  }, outputUpdateIntervalMs);
}

function scheduleLiveResultsUpdate() {
  if (liveResultsTimer || !panelState || !panelState.liveResults) {
    return;
  }

  liveResultsTimer = setTimeout(() => {
    liveResultsTimer = undefined;
    if (!panelState || !panelState.liveResults) {
      return;
    }
    updatePanelResults();
    scheduleLiveResultsUpdate();
  }, liveResultsIntervalMs);
}

function clearLiveResultsTimer() {
  if (liveResultsTimer) {
    clearTimeout(liveResultsTimer);
    liveResultsTimer = undefined;
  }
}

function flushPanelOutput() {
  if (outputUpdateTimer) {
    clearTimeout(outputUpdateTimer);
    outputUpdateTimer = undefined;
  }
  updatePanelOutput();
}

function updatePanelOutput() {
  if (!panelState || !panelState.panel) {
    return;
  }

  const resultsHtml = buildCurrentResultsHtml();
  const output = formatDisplayedOutput(panelState.output || '');
  panelState.panel.webview.postMessage({
    command: 'updateOutput',
    output,
    outputHtml: linkifyDiagnostics(output),
    status: panelState.status || 'idle',
    statusText: statusLabel(panelState.status || 'idle'),
    focusOutput: panelState.focusOutput === true,
    resultsHtml
  });
  panelState.focusOutput = false;
}

function updatePanelResults() {
  if (!panelState || !panelState.panel || !panelState.target) {
    return;
  }

  panelState.panel.webview.postMessage({
    command: 'updateResults',
    status: panelState.status || 'idle',
    html: buildCurrentResultsHtml()
  });
}

function buildCurrentResultsHtml() {
  if (!panelState || !panelState.target) {
    return '';
  }

  const cases = readCases(panelState.target.testDir);
  const results = parseOjOutput(panelState.rawOutput || panelState.output || '', cases);
  applyActualOutputsToResults(results, panelState.actualOutputs);
  const sampleByName = new Map(cases.map((testCase) => [testCase.name, testCase]));
  return buildResultsHtml(results, sampleByName, panelState.status || 'idle', panelState.excludedTestCases || []);
}

function renderPanel() {
  if (!panelState || !panelState.panel) {
    return;
  }
  const target = panelState.target;
  const cases = readCases(target.testDir);
  const command = buildRunCommand(target.filePath);
  const randomFiles = readRunnableFiles(target.rootDir);
  const webview = panelState.panel.webview;
  const asset = (...segments) => webview.asWebviewUri(vscode.Uri.joinPath(extensionContext.extensionUri, 'media', ...segments)).toString();
  panelState.terminalViewId = ++terminalViewId;
  panelState.terminalReady = false;

  panelState.panel.title = `OJ: ${path.basename(target.filePath)}`;
  panelState.panel.webview.html = getHtml({
    filePath: target.filePath,
    rootDir: target.rootDir,
    testDir: target.testDir,
    cases,
    command,
    output: panelState.output || '',
    rawOutput: panelState.rawOutput || panelState.output || '',
    actualOutputs: panelState.actualOutputs || {},
    status: panelState.status || 'idle',
    focusOutput: panelState.focusOutput === true,
    errorJudgeEnabled: panelState.errorJudgeEnabled === true,
    errorTolerance: panelState.errorTolerance || '1e-6',
    ignoreSpacesEnabled: panelState.ignoreSpacesEnabled === true,
    nimReleaseEnabled: panelState.nimReleaseEnabled === true,
    cppFastEnabled: panelState.cppFastEnabled === true,
    tleLimit: panelState.tleLimit || '2',
    mleLimit: panelState.mleLimit || '1024',
    excludedTestCases: panelState.excludedTestCases || [],
    randomFiles,
    randomActual: panelState.randomActual || target.filePath,
    randomExpected: panelState.randomExpected || '',
    randomExpectedEnabled: panelState.randomExpectedEnabled !== false,
    randomGenerator: panelState.randomGenerator || '',
    viewMode: panelState.viewMode || 'tests',
    terminalViewId: panelState.terminalViewId,
    terminalAssets: {
      style: asset('vendor', 'xterm.css'),
      script: asset('vendor', 'xterm.js'),
      fit: asset('vendor', 'addon-fit.js'),
      client: asset('terminal.js')
    }
  });
  panelState.focusOutput = false;
  syncTerminalActivity();
}

function statusLabel(status) {
  return {
    idle: 'Ready',
    running: 'Running',
    passed: 'Passed',
    failed: 'Failed',
    stopped: 'Stopped'
  }[status] || status;
}

function resolveTarget(editor) {
  editor = editor || vscode.window.activeTextEditor;
  if (!editor || editor.document.uri.scheme !== 'file') {
    return undefined;
  }

  const filePath = editor.document.uri.fsPath;
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
  const workspaceRoot = workspaceFolder ? workspaceFolder.uri.fsPath : path.parse(filePath).root;
  const rootDir = findOjRoot(path.dirname(filePath), workspaceRoot);

  if (!rootDir) {
    return {
      filePath,
      rootDir: workspaceRoot,
      testDir: path.join(workspaceRoot, getConfig('testDirectoryName'))
    };
  }

  return {
    filePath,
    rootDir,
    testDir: path.join(rootDir, getConfig('testDirectoryName'))
  };
}

function findOjRoot(startDir, stopDir) {
  let dir = startDir;
  while (true) {
    const testDir = path.join(dir, getConfig('testDirectoryName'));
    if (isDirectory(testDir)) {
      return dir;
    }
    if (samePath(dir, stopDir) || samePath(dir, path.dirname(dir))) {
      return isDirectory(path.join(stopDir, getConfig('testDirectoryName'))) ? stopDir : undefined;
    }
    dir = path.dirname(dir);
  }
}

function readCases(testDir) {
  if (!isDirectory(testDir)) {
    return [];
  }

  const entries = fs.readdirSync(testDir)
    .filter((name) => name.endsWith('.in'))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  return entries.map((inputName) => {
    const base = inputName.slice(0, -3);
    const outputName = `${base}.out`;
    const inputPath = path.join(testDir, inputName);
    const outputPath = path.join(testDir, outputName);
    return {
      name: base,
      inputName,
      inputPath,
      outputName: fs.existsSync(outputPath) ? outputName : undefined,
      outputPath: fs.existsSync(outputPath) ? outputPath : undefined,
      input: readFilePreview(inputPath),
      output: fs.existsSync(outputPath) ? readFilePreview(outputPath) : ''
    };
  });
}

function readRunnableFiles(rootDir) {
  const result = [];
  const ignoredDirs = new Set([
    '.git',
    '.hg',
    '.svn',
    '.vscode',
    'node_modules',
    'test',
    'tests',
    'dist',
    'build',
    'target',
    '__pycache__'
  ]);
  const maxFiles = 800;

  function visit(dir) {
    if (result.length >= maxFiles) {
      return;
    }

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_error) {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    for (const entry of entries) {
      if (result.length >= maxFiles) {
        return;
      }

      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!ignoredDirs.has(entry.name)) {
          visit(entryPath);
        }
        continue;
      }
      if (entry.isFile() && isRunnableFile(entryPath)) {
        result.push({
          filePath: entryPath,
          label: path.relative(rootDir, entryPath) || path.basename(entryPath)
        });
      }
    }
  }

  visit(rootDir);
  if (!result.some((item) => samePath(item.filePath, panelState.target.filePath))) {
    result.unshift({
      filePath: panelState.target.filePath,
      label: path.relative(rootDir, panelState.target.filePath) || path.basename(panelState.target.filePath)
    });
  }
  return result;
}

function readFilePreview(filePath) {
  const size = fs.statSync(filePath).size;
  // Read only a short prefix, plus enough bytes to finish a UTF-8 character.
  const bytesToRead = Math.min(size, maxCasePreviewBytes + 4);
  const buffer = Buffer.alloc(bytesToRead);
  const fd = fs.openSync(filePath, 'r');

  try {
    const bytesRead = fs.readSync(fd, buffer, 0, bytesToRead, 0);
    return formatCasePreview(buffer.subarray(0, bytesRead).toString('utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

function formatCasePreview(value) {
  const text = String(value || '');
  // Bound the conversion too, even for large cached actual outputs.
  const buffer = Buffer.from(text.slice(0, maxCasePreviewBytes + 1), 'utf8');
  if (buffer.length <= maxCasePreviewBytes) return text;
  let end = maxCasePreviewBytes;
  while ((buffer[end] & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString('utf8') + '\n... truncated ...';
}

function buildRunCommand(filePath) {
  const ext = path.extname(filePath).replace(/^\./, '');
  const templates = getConfig('commandTemplates') || {};
  const template = templates[ext];
  if (!template) {
    return undefined;
  }

  return expandTemplate(template, filePath);
}

function expandTemplate(template, filePath) {
  const values = buildTemplateValues(filePath);
  return String(template).replace(/\$\{([^}]+)\}/g, (_, key) => values[key] || '');
}

function buildTemplateValues(filePath) {
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
  return {
    file: filePath,
    fileDir: path.dirname(filePath),
    fileBasename: path.basename(filePath),
    fileBasenameNoExt: path.basename(filePath, path.extname(filePath)),
    workspaceFolder: workspaceFolder ? workspaceFolder.uri.fsPath : path.dirname(filePath)
  };
}

function isRunnableFile(filePath) {
  const ext = path.extname(filePath).replace(/^\./, '');
  const templates = getConfig('commandTemplates') || {};
  return Boolean(ext && templates[ext]);
}

function parseOjOutput(output, testCases) {
  const lines = normalizeOjOutputLines(output);
  // INFO also contains version checks and HTTP logs; only known names start cases.
  const caseNames = new Set(testCases.map((testCase) => testCase.name));
  const cases = [];
  let current;
  let blockKey;
  let summary;

  for (const line of lines) {
    const timeMatch = line.match(/^\[INFO\]\s+time:\s+(.+)$/);
    if (timeMatch && current) {
      current.time = timeMatch[1].trim();
      current.timeSeconds = parseTimeSeconds(current.time);
      current.timeDisplay = formatTimeMs(current.timeSeconds);
      blockKey = undefined;
      continue;
    }

    const memoryMatch = line.match(/^\[INFO\]\s+(?:memory|memory usage|peak memory):\s+(.+)$/);
    if (memoryMatch && current) {
      current.memory = memoryMatch[1].trim();
      current.memoryMb = parseMemoryMb(current.memory);
      current.memoryDisplay = formatMemoryMb(current.memoryMb);
      blockKey = undefined;
      continue;
    }

    const caseMatch = line.match(/^\[INFO\]\s+(.+)$/);
    if (caseMatch && caseNames.has(caseMatch[1].trim())) {
      current = {
        name: caseMatch[1].trim(),
        verdict: 'RUNNING',
        time: '',
        memory: '',
        diagnostics: ''
      };
      cases.push(current);
      blockKey = undefined;
      continue;
    }

    if (/^\[INFO\]\s+(slowest:|max memory:|\d+\s+cases found)/.test(line)) {
      blockKey = undefined;
      continue;
    }

    if (caseMatch && !blockKey) {
      continue;
    }

    const warningMatch = line.match(/^\[WARNING\]\s+(.+)$/);
    if (warningMatch && current) {
      current.warning = warningMatch[1].trim();
      current.ignoreSpacesHint = /ignore-spaces \(-S\)/.test(current.warning);
      blockKey = undefined;
      continue;
    }

    const verdictMatch = line.match(/^\[(SUCCESS|FAILURE)\]\s+([A-Z][A-Z0-9_]*)(?::\s*(.*))?\s*$/);
    if (verdictMatch && current) {
      current.verdict = verdictMatch[2].trim();
      current.verdictDetail = verdictMatch[3] ? verdictMatch[3].trim() : '';
      current.kind = verdictMatch[1] === 'SUCCESS' ? 'success' : 'failure';
      blockKey = undefined;
      continue;
    }

    const summaryMatch = line.match(/^\[(SUCCESS|FAILURE)\]\s+test\s+(passed|failed):\s+(\d+)\s+AC\s+\/\s+(\d+)\s+cases/);
    if (summaryMatch) {
      summary = {
        kind: summaryMatch[1] === 'SUCCESS' ? 'success' : 'failure',
        text: `${summaryMatch[3]} AC / ${summaryMatch[4]} cases`,
        passed: Number(summaryMatch[3]),
        total: Number(summaryMatch[4])
      };
      current = undefined;
      blockKey = undefined;
      continue;
    }

    const simpleSummaryMatch = line.match(/^\[(SUCCESS|FAILURE)\]\s+test\s+(success|failed):\s+(\d+)\s+cases\s*$/);
    if (simpleSummaryMatch) {
      summary = {
        kind: simpleSummaryMatch[1] === 'SUCCESS' ? 'success' : 'failure',
        text: `${simpleSummaryMatch[3]} cases`,
        passed: simpleSummaryMatch[2] === 'success' ? Number(simpleSummaryMatch[3]) : undefined,
        total: Number(simpleSummaryMatch[3])
      };
      current = undefined;
      blockKey = undefined;
      continue;
    }

    const blockMatch = line.match(/^(input|output|expected):$/);
    if (blockMatch && current) {
      blockKey = blockMatch[1];
      current[blockKey] = '';
      continue;
    }

    if (blockKey && current) {
      current[blockKey] += `${line}\n`;
      continue;
    }

    if (current && line.trim() && !isRunnerNoise(line)) {
      current.diagnostics += `${line}\n`;
    }
  }

  return {
    cases,
    summary,
    hasResults: cases.length > 0 || Boolean(summary)
  };
}

function applyActualOutputsToResults(results, actualOutputs) {
  if (!results || !Array.isArray(results.cases) || !actualOutputs || typeof actualOutputs !== 'object') {
    return;
  }

  for (const testCase of results.cases) {
    if (verdictClass(testCase.verdict) !== 'ac' &&
        Object.prototype.hasOwnProperty.call(actualOutputs, testCase.name) &&
        typeof actualOutputs[testCase.name] === 'string') {
      testCase.output = actualOutputs[testCase.name];
    }
  }
}

function normalizeOjOutputLines(output) {
  return String(output || '')
    .replace(/([^\r\n])(\[(?:INFO|WARNING|SUCCESS|FAILURE)\]\s+)/g, '$1\n$2')
    .split(/\r?\n/);
}

function resultDetailHtml(testCase, sampleCase, selected) {
  const className = verdictClass(testCase.verdict);
  const input = sampleCase.input;
  const expected = sampleCase.outputName ? sampleCase.output : '(no .out file)';
  const output = testCase.output || (className === 'ac' ? '(oj did not print output for AC; it matched expected)' : '');
  const row = `
    <span class="case-title">
      <label class="case-select" title="Run this case when pressing the main Run button">
        <input type="checkbox" data-case-select="${escapeHtml(testCase.name)}" ${selected ? 'checked' : ''}>
      </label>
      <span>${escapeHtml(testCase.name)}</span>
    </span>
    <span class="case-metrics" data-result-part="verdict">
      <span class="verdict ${escapeHtml(className)}">${escapeHtml(testCase.verdict)}</span>
      ${testCase.ignoreSpacesHint ? '<span class="hint-badge">-S may AC</span>' : ''}
      <span class="result-time ${testCase.timeSeconds >= 1 ? 'metric-warn' : ''}">${escapeHtml(testCase.timeDisplay || '')}</span>
      <span class="result-memory ${testCase.memoryMb >= 500 ? 'metric-warn' : ''}">${escapeHtml(testCase.memoryDisplay || '')}</span>
    </span>
    <span class="case-actions">
      <button class="case-edit secondary" data-edit-case="${escapeHtml(testCase.name)}" title="Edit this test case">Edit</button>
      <button class="case-delete secondary" data-delete-case="${escapeHtml(testCase.name)}" title="Delete this test case">Delete</button>
      <button class="case-run" data-run-case="${escapeHtml(testCase.name)}" title="Run this case and show output below. Shift+Click runs it in a terminal.">Run</button>
    </span>
  `;
  const warningText = testCase.warning
    ? (testCase.ignoreSpacesHint ? 'This case may pass with Ignore spaces (-S).' : testCase.warning)
    : testCase.verdictDetail;
  const warningHtml = warningText
    ? `<div class="result-warning">${escapeHtml(formatCasePreview(warningText))}</div>`
    : '';
  const diagnosticsHtml = testCase.diagnostics
    ? `
      <div class="diagnostics">
        <h3>Error Output</h3>
        <pre>${linkifyDiagnostics(trimTrailingNewline(formatCasePreview(testCase.diagnostics)))}</pre>
      </div>
    `
    : '';

  return `
    <details class="result-detail ${escapeHtml(className)}" data-result-case="${escapeHtml(testCase.name)}" open>
      <summary class="result-summary">${row}</summary>
      <div data-result-part="diagnostics">${warningHtml}${diagnosticsHtml}</div>
      <div class="diff-grid">
        <section>
          <h3>Input</h3>
          <pre>${escapeHtml(trimTrailingNewline(formatCasePreview(input)))}</pre>
        </section>
        <section>
          <h3>Output</h3>
          <pre data-result-part="output" class="${className === 'ac' && !testCase.output ? 'muted-pre' : ''}">${escapeHtml(trimTrailingNewline(formatCasePreview(output)))}</pre>
        </section>
        <section>
          <h3>Expected</h3>
          <pre>${escapeHtml(trimTrailingNewline(formatCasePreview(expected)))}</pre>
        </section>
      </div>
    </details>
  `;
}

function buildResultsHtml(results, sampleByName, status, excludedTestCases = []) {
  if (sampleByName.size === 0) {
    return '<div class="empty">No test cases found. Use Add to create a test case.</div>';
  }

  const statusText = statusLabel(status);
  const resultByName = new Map(results.cases.map((testCase) => [testCase.name, testCase]));
  let maxTime;
  let maxMemory;
  for (const testCase of results.cases) {
    if (Number.isFinite(testCase.timeSeconds)) {
      maxTime = Math.max(maxTime ?? 0, testCase.timeSeconds);
    }
    if (Number.isFinite(testCase.memoryMb)) {
      maxMemory = Math.max(maxMemory ?? 0, testCase.memoryMb);
    }
  }
  return `
    <div class="results ${escapeHtml(results.summary ? results.summary.kind : status)}">
      <div class="results-head">
        <span class="results-summary">${escapeHtml(results.summary ? results.summary.text : statusText)}</span>
        <span class="results-max-metrics case-metrics">
          <span class="result-time ${maxTime >= 1 ? 'metric-warn' : ''}">Max time: ${escapeHtml(formatTimeMs(maxTime) || '—')}</span>
          <span class="result-memory ${maxMemory >= 500 ? 'metric-warn' : ''}">Max memory: ${escapeHtml(formatMemoryMb(maxMemory) || '—')}</span>
        </span>
      </div>
      <div class="result-list">
        ${Array.from(sampleByName.values(), (sampleCase) => {
          const selected = !excludedTestCases.includes(sampleCase.name);
          const result = resultByName.get(sampleCase.name) || {
            name: sampleCase.name,
            verdict: !selected ? 'SKIPPED' : status === 'running' ? 'PENDING' : 'NOT RUN'
          };
          return resultDetailHtml(result, sampleCase, selected);
        }).join('')}
      </div>
    </div>
  `;
}

function getHtml(data) {
  const results = parseOjOutput(data.rawOutput || data.output, data.cases);
  applyActualOutputsToResults(results, data.actualOutputs);
  const sampleByName = new Map(data.cases.map((testCase) => [testCase.name, testCase]));
  const excludedTestCases = Array.isArray(data.excludedTestCases) ? data.excludedTestCases : [];
  const statusText = statusLabel(data.status);
  const randomFiles = Array.isArray(data.randomFiles) ? data.randomFiles : [];
  const randomActual = pickRandomDefault(data.randomActual || data.filePath, randomFiles, () => true);
  const randomExpected = pickRandomDefault(data.randomExpected, randomFiles, (item) =>
    item.filePath !== randomActual && /(^|[\\/])(naive|expected|correct|slow)\./i.test(item.filePath)
  ) || pickRandomDefault('', randomFiles, (item) => item.filePath !== randomActual);
  const randomGenerator = pickRandomDefault(data.randomGenerator, randomFiles, (item) =>
    item.filePath !== randomActual && item.filePath !== randomExpected && /(random|generator|generate|make|maker)/i.test(item.filePath)
  ) || pickRandomDefault('', randomFiles, (item) => item.filePath !== randomActual && item.filePath !== randomExpected);
  const randomExpectedEnabled = data.randomExpectedEnabled !== false;
  const isRandomView = data.viewMode === 'random';
  const isRunView = data.viewMode === 'run';
  const isTestView = !isRandomView && !isRunView;
  const randomOptionsHtml = randomFiles.map((item) =>
    `<option value="${escapeHtml(item.filePath)}">${escapeHtml(item.label)}</option>`
  ).join('');

  const resultsHtml = buildResultsHtml(results, sampleByName, data.status, excludedTestCases);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  ${data.terminalAssets ? `<link rel="stylesheet" href="${escapeHtml(data.terminalAssets.style)}">` : ''}
  <style>
    :root {
      color-scheme: light dark;
      --border: var(--vscode-panel-border);
      --muted: var(--vscode-descriptionForeground);
      --bg-soft: var(--vscode-editor-inactiveSelectionBackground);
      --button: var(--vscode-button-background);
      --button-fg: var(--vscode-button-foreground);
      --danger: var(--vscode-errorForeground);
      --ok: var(--vscode-testing-iconPassed);
      --warn: var(--vscode-testing-iconQueued);
    }
    * { box-sizing: border-box; }
    html { scrollbar-gutter: stable; }
    body {
      margin: 0;
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
    }
    header {
      position: sticky;
      top: 0;
      z-index: 1;
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 12px;
      align-items: center;
      padding: 12px 16px;
      border-bottom: 1px solid var(--border);
      background: var(--vscode-editor-background);
    }
    h1 {
      margin: 0;
      font-size: 15px;
      font-weight: 600;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .meta {
      margin-top: 4px;
      color: var(--muted);
      font-size: 12px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .actions {
      display: flex;
      gap: 8px;
      align-items: center;
    }
    .actions > button, .actions > .status {
      flex: 0 0 88px;
      width: 88px;
      white-space: nowrap;
    }
    .actions > button:disabled {
      opacity: 0.45;
      cursor: default;
    }
    button {
      border: 0;
      border-radius: 4px;
      padding: 6px 10px;
      color: var(--button-fg);
      background: var(--button);
      cursor: pointer;
      font: inherit;
      min-width: 72px;
    }
    button.secondary {
      color: var(--vscode-button-secondaryForeground);
      background: var(--vscode-button-secondaryBackground);
    }
    .status {
      display: inline-flex;
      align-items: center;
      min-width: 72px;
      color: var(--muted);
      font-size: 12px;
    }
    .status.passed { color: var(--ok); }
    .status.failed { color: var(--danger); }
    .view-tabs {
      display: inline-flex;
      flex-shrink: 0;
      gap: 2px;
      padding: 2px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--bg-soft);
    }
    .view-tabs button {
      min-width: 58px;
      padding: 4px 8px;
      color: var(--vscode-button-secondaryForeground);
      background: transparent;
    }
    .view-tabs button.active {
      color: var(--button-fg);
      background: var(--button);
    }
    .view-panel[hidden] {
      display: none;
    }
    .terminal-host {
      position: relative;
      min-height: 0;
      overflow: hidden;
      padding: 8px;
      background: var(--vscode-terminal-background, var(--vscode-panel-background, var(--vscode-editor-background)));
    }
    .terminal-host .xterm { height: 100%; }
    .terminal-surface {
      position: absolute;
      inset: 8px;
      overflow: hidden;
    }
    .terminal-surface .xterm-viewport { overflow-y: hidden !important; }
    .terminal-scrollbar {
      position: absolute;
      top: 8px;
      right: 8px;
      bottom: 8px;
      width: 15px;
      overflow-y: scroll;
      overflow-x: hidden;
      scrollbar-color: var(--vscode-scrollbarSlider-background, rgba(128, 128, 128, 0.4)) transparent;
    }
    .terminal-scrollbar > div { width: 1px; pointer-events: none; }
    .terminal-status {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }
    body.run-mode {
      height: 100vh;
      display: grid;
      grid-template-rows: auto minmax(0, 1fr);
      overflow: hidden;
    }
    body.run-mode main {
      min-height: 0;
      padding: 0;
      gap: 0;
      grid-template-rows: minmax(0, 1fr);
    }
    body.run-mode #runView {
      display: grid;
      min-height: 0;
      grid-template-rows: minmax(0, 1fr);
    }
    .case-title {
      display: inline-flex;
      gap: 8px;
      align-items: center;
      min-width: 0;
    }
    .case-select {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 28px;
      margin: -6px -4px -6px -6px;
      cursor: pointer;
    }
    .case-select input {
      appearance: none;
      width: 18px;
      height: 18px;
      margin: 0;
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, var(--border));
      border-radius: 4px;
    }
    .case-select input:checked {
      background: var(--button);
      border-color: var(--button);
    }
    .case-select input:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: 2px;
    }
    main {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 14px;
      padding: 14px 16px 20px;
    }
    .command, .empty {
      padding: 10px 12px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--bg-soft);
      overflow-wrap: anywhere;
    }
    .empty code { font-family: var(--vscode-editor-font-family); }
    .run-options {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 12px;
    }
    .option-row {
      display: flex;
      gap: 12px;
      align-items: center;
      flex-wrap: wrap;
    }
    .check-row {
      display: inline-flex;
      gap: 6px;
      align-items: center;
      min-height: 26px;
      cursor: pointer;
      user-select: none;
      color: var(--muted);
    }
    .check-row input {
      appearance: none;
      width: 15px;
      height: 15px;
      margin: 0;
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, var(--border));
      border-radius: 3px;
      display: grid;
      place-content: center;
    }
    .check-row input:checked {
      background: var(--button);
      border-color: var(--button);
    }
    .check-row input:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: 2px;
    }
    .tolerance {
      display: inline-flex;
      gap: 6px;
      align-items: center;
      color: var(--muted);
    }
    .tolerance input {
      width: 92px;
      min-height: 26px;
      padding: 3px 6px;
      color: var(--vscode-input-foreground);
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, var(--border));
      border-radius: 4px;
      font: inherit;
    }
    .tolerance input:disabled {
      opacity: 0.55;
    }
    .error-option.hidden {
      display: none;
    }
    .random-panel {
      display: grid;
      gap: 14px;
    }
    .random-picker {
      border: 1px solid var(--border);
      border-radius: 6px;
      overflow: hidden;
    }
    .random-picker-head {
      display: flex;
      justify-content: space-between;
      gap: 12px;
      align-items: center;
      padding: 9px 12px;
      background: var(--bg-soft);
      border-bottom: 1px solid var(--border);
    }
    .random-picker-head h2 {
      margin: 0;
    }
    .random-fields {
      display: grid;
      gap: 12px;
      padding: 12px;
    }
    .random-field {
      display: grid;
      grid-template-columns: 140px minmax(0, 1fr);
      gap: 10px;
      align-items: center;
    }
    .random-field span {
      color: var(--muted);
      font-size: 12px;
      font-weight: 600;
    }
    .random-field select {
      width: 100%;
      min-height: 30px;
      color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground));
      background: var(--vscode-dropdown-background, var(--vscode-input-background));
      border: 1px solid var(--vscode-dropdown-border, var(--vscode-input-border, var(--border)));
      border-radius: 4px;
      font: inherit;
    }
    .random-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      padding: 0 12px 12px;
    }
    .random-empty {
      padding: 12px;
      color: var(--muted);
    }
    .results {
      border: 1px solid var(--border);
      border-radius: 6px;
      overflow: hidden;
    }
    .results.success { border-color: color-mix(in srgb, var(--ok), var(--border) 45%); }
    .results.failure { border-color: color-mix(in srgb, var(--danger), var(--border) 45%); }
    .results-head {
      display: flex;
      justify-content: space-between;
      gap: 12px;
      align-items: center;
      padding: 9px 12px;
      background: var(--bg-soft);
      border-bottom: 1px solid var(--border);
    }
    .results-head h2 { margin: 0; }
    .results-max-metrics { justify-content: flex-end; }
    .results-summary {
      color: var(--muted);
      font-size: 12px;
      white-space: nowrap;
    }
    .result-list {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      background: var(--vscode-editor-background);
    }
    .result-item {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto auto;
      gap: 8px;
      align-items: center;
      padding: 9px 10px;
      background: var(--vscode-editor-background);
      border-bottom: 1px solid var(--border);
      min-height: 38px;
    }
    .result-item:last-child { border-bottom: 0; }
    .result-detail {
      background: var(--vscode-editor-background);
      border-bottom: 1px solid var(--border);
    }
    .result-detail:last-child { border-bottom: 0; }
    .result-summary {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto auto;
      gap: 8px;
      align-items: center;
      justify-content: initial;
      padding: 9px 10px;
      background: var(--vscode-editor-background);
      min-height: 38px;
    }
    .result-summary::marker { color: var(--muted); }
    .case-metrics {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
    }
    #resultsMount { margin-top: 10px; }
    .result-list { overflow-anchor: none; }
    .result-name {
      display: inline-flex;
      gap: 8px;
      align-items: center;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .result-name > span:first-child {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .result-time,
    .result-memory {
      color: var(--muted);
      font-size: 12px;
      white-space: nowrap;
    }
    .metric-warn {
      color: var(--vscode-editorWarning-foreground, var(--warn));
      font-weight: 700;
    }
    .hint-badge {
      display: inline-flex;
      align-items: center;
      height: 20px;
      padding: 0 6px;
      border-radius: 4px;
      color: var(--vscode-editor-background);
      background: var(--warn);
      font-size: 11px;
      font-weight: 700;
      white-space: nowrap;
    }
    .result-warning {
      padding: 8px 10px;
      color: var(--vscode-editorWarning-foreground, var(--warn));
      background: var(--vscode-inputValidation-warningBackground, var(--bg-soft));
      border-top: 1px solid var(--border);
      font-size: 12px;
    }
    .diagnostics {
      border-top: 1px solid var(--border);
    }
    .diagnostics pre {
      margin: 0;
      padding: 10px;
      min-height: 48px;
      max-height: 220px;
      overflow: auto;
      color: var(--vscode-foreground);
      background: var(--vscode-terminal-background, var(--vscode-editor-background));
      font-family: var(--vscode-editor-font-family);
      font-size: var(--vscode-editor-font-size);
      line-height: 1.45;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .diagnostic-link {
      color: var(--vscode-foreground);
      text-decoration: underline;
      cursor: pointer;
    }
    .verdict {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 34px;
      height: 20px;
      padding: 0 6px;
      border-radius: 4px;
      font-size: 11px;
      font-weight: 700;
      line-height: 1;
      color: var(--vscode-badge-foreground);
      background: var(--vscode-badge-background);
    }
    .verdict.ac {
      color: var(--vscode-editor-background);
      background: var(--ok);
    }
    .verdict.wa,
    .verdict.tle,
    .verdict.mle,
    .verdict.re,
    .verdict.ce,
    .verdict.failure {
      color: var(--vscode-editor-background);
      background: var(--danger);
    }
    .verdict.running {
      color: var(--vscode-editor-background);
      background: var(--warn);
    }
    .diff-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      border-top: 1px solid var(--border);
    }
    .diff-grid section {
      border-right: 1px solid var(--border);
    }
    .diff-grid section:last-child {
      border-right: 0;
    }
    .diff-grid pre {
      max-height: 220px;
      min-height: 56px;
    }
    .diff-grid pre.muted-pre {
      color: var(--muted);
      white-space: pre-wrap;
    }
    body.layout-stacked .diff-grid,
    body.layout-stacked .case-grid {
      grid-template-columns: 1fr;
    }
    body.layout-stacked .diff-grid section,
    body.layout-stacked .case-grid section {
      border-right: 0;
      border-bottom: 1px solid var(--border);
    }
    body.layout-stacked .diff-grid section:last-child,
    body.layout-stacked .case-grid section:last-child {
      border-bottom: 0;
    }
    .case {
      border: 1px solid var(--border);
      border-radius: 6px;
      overflow: hidden;
    }
    .test-header {
      display: flex;
      justify-content: space-between;
      gap: 12px;
      align-items: center;
      margin-top: 4px;
    }
    .test-header h2 {
      margin: 0;
    }
    .bulk-actions {
      display: inline-flex;
      gap: 6px;
      align-items: center;
    }
    .bulk-actions button {
      min-width: 48px;
      padding: 3px 8px;
      font-size: 12px;
      line-height: 1.3;
    }
    summary {
      display: flex;
      justify-content: space-between;
      gap: 12px;
      padding: 9px 12px;
      cursor: pointer;
      background: var(--bg-soft);
    }
    summary small {
      color: var(--muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .case-actions {
      display: inline-flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      min-width: 0;
    }
    .case-run {
      min-width: 44px;
      padding: 3px 8px;
      font-size: 12px;
      line-height: 1.3;
    }
    .case-edit {
      min-width: 44px;
      padding: 3px 8px;
      font-size: 12px;
      line-height: 1.3;
    }
    .case-delete {
      min-width: 54px;
      padding: 3px 8px;
      font-size: 12px;
      line-height: 1.3;
    }
    .case-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0;
      border-top: 1px solid var(--border);
    }
    section {
      min-width: 0;
      border-right: 1px solid var(--border);
    }
    section:last-child { border-right: 0; }
    h2 {
      margin: 4px 0 0;
      font-size: 13px;
      font-weight: 600;
    }
    h3 {
      margin: 0;
      padding: 8px 10px;
      color: var(--muted);
      font-size: 12px;
      font-weight: 600;
      border-bottom: 1px solid var(--border);
    }
    pre {
      margin: 0;
      padding: 10px;
      min-height: 80px;
      max-height: 360px;
      overflow: auto;
      font-family: var(--vscode-editor-font-family);
      font-size: var(--vscode-editor-font-size);
      line-height: 1.45;
      white-space: pre;
    }
    .output {
      border: 1px solid var(--border);
      border-radius: 6px;
      overflow: hidden;
    }
    .output pre {
      max-height: 420px;
      background: var(--vscode-terminal-background, var(--vscode-editor-background));
    }
    .case-editor {
      border: 1px solid var(--border);
      border-radius: 6px;
      overflow: hidden;
      margin-bottom: 12px;
    }
    .case-editor[hidden] {
      display: none;
    }
    .case-editor-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      padding: 9px 12px;
      background: var(--bg-soft);
      border-bottom: 1px solid var(--border);
    }
    .case-editor-head strong {
      font-size: 13px;
    }
    .case-editor-form {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 12px;
      padding: 12px;
    }
    .case-editor-name {
      display: grid;
      gap: 6px;
    }
    .case-editor-name span,
    .case-editor-field h3 {
      margin: 0;
      padding: 0;
      border: 0;
      color: var(--muted);
      font-size: 12px;
      font-weight: 600;
    }
    .case-editor-name input,
    .case-editor-field textarea {
      width: 100%;
      color: var(--vscode-input-foreground);
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, var(--border));
      border-radius: 4px;
      font: inherit;
    }
    .case-editor-name input {
      min-height: 30px;
      padding: 4px 8px;
    }
    .case-editor-field {
      display: grid;
      gap: 6px;
    }
    .case-editor-field textarea {
      min-height: 160px;
      padding: 8px 10px;
      resize: vertical;
      font-family: var(--vscode-editor-font-family);
      white-space: pre;
    }
    .case-editor-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
    }
    @media (max-width: 720px) {
      header { grid-template-columns: 1fr; }
      .actions { flex-wrap: wrap; }
      .random-field { grid-template-columns: 1fr; }
      .case-grid { grid-template-columns: 1fr; }
      .diff-grid { grid-template-columns: 1fr; }
      .result-summary { grid-template-columns: minmax(0, 1fr) auto; }
      .case-metrics { grid-row: 2; grid-column: 1 / -1; }
      section { border-right: 0; border-bottom: 1px solid var(--border); }
      section:last-child { border-bottom: 0; }
    }
  </style>
</head>
<body class="${isRunView ? 'run-mode' : ''}">
  <header>
    <div>
      <h1>${escapeHtml(path.basename(data.filePath))}</h1>
      <div class="meta">${escapeHtml(data.rootDir)}</div>
    </div>
    <div class="actions">
      <span id="status" class="status ${escapeHtml(data.status)}" ${isRunView ? 'style="visibility: hidden"' : ''}>${escapeHtml(statusText)}</span>
      <div class="view-tabs" role="tablist">
        <button id="showTestView" class="${isTestView ? 'active' : ''}" type="button">Tests</button>
        <button id="showRandomView" class="${isRandomView ? 'active' : ''}" type="button">Random</button>
        <button id="showRunView" class="${isRunView ? 'active' : ''}" type="button">Terminal</button>
      </div>
      <button id="run">${isTestView && data.status === 'running' ? 'Running' : (isRandomView ? 'Random' : 'Run')}</button>
      <button id="stop" class="secondary">Stop</button>
      <button id="layoutToggle" class="secondary" title="Toggle case panes between columns and stacked rows" ${isTestView ? '' : 'disabled'}>Stack</button>
      <button id="refresh" class="secondary">Refresh</button>
    </div>
  </header>
  <main>
    <div id="testView" class="view-panel" ${isTestView ? '' : 'hidden'}>
      <div class="command">
        <div class="run-options">
          <div class="option-row">
            <label class="check-row">
              <input id="errorJudgeEnabled" type="checkbox" ${data.errorJudgeEnabled ? 'checked' : ''}>
              <span>Use -e</span>
            </label>
            <label class="tolerance error-option ${data.errorJudgeEnabled ? '' : 'hidden'}">
              <span>Error</span>
              <input id="errorTolerance" type="text" value="${escapeHtml(data.errorTolerance || '1e-6')}" ${data.errorJudgeEnabled ? '' : 'disabled'}>
            </label>
            <label class="check-row">
              <input id="ignoreSpacesEnabled" type="checkbox" ${data.ignoreSpacesEnabled ? 'checked' : ''}>
              <span>Ignore spaces (-S)</span>
            </label>
            ${path.extname(data.filePath) === '.nim' ? `<label class="check-row">
              <input id="nimReleaseEnabled" type="checkbox" ${data.nimReleaseEnabled ? 'checked' : ''}>
              <span>Use -d:release</span>
            </label>` : ''}
            ${['.cpp', '.cxx', '.cc'].includes(path.extname(data.filePath)) ? `<label class="check-row">
              <input id="cppFastEnabled" type="checkbox" ${data.cppFastEnabled ? 'checked' : ''}>
              <span>Fast mode (C++)</span>
            </label>` : ''}
          </div>
          <div class="option-row">
            <label class="tolerance">
              <span>TL</span>
              <input id="tleLimit" type="text" value="${escapeHtml(data.tleLimit || '2')}">
            </label>
            <label class="tolerance">
              <span>ML</span>
              <input id="mleLimit" type="text" value="${escapeHtml(data.mleLimit || '1024')}">
            </label>
          </div>
        </div>
      </div>
      <div>
        <div class="test-header">
          <h2>Test Cases</h2>
          <div class="bulk-actions">
            <button id="addCase" class="secondary">Add</button>
            <button id="selectAllCases" class="secondary">All</button>
            <button id="selectNoCases" class="secondary">None</button>
          </div>
        </div>
        <div id="caseEditor" class="case-editor" hidden>
          <div class="case-editor-head">
            <strong id="caseEditorTitle">Edit Test Case</strong>
          </div>
          <div class="case-editor-form">
            <label class="case-editor-name">
              <span>Name</span>
              <input id="caseEditorName" type="text" placeholder="sample-1">
            </label>
            <label class="case-editor-field">
              <h3>Input</h3>
              <textarea id="caseEditorInput" spellcheck="false"></textarea>
            </label>
            <label class="case-editor-field">
              <h3>Expected Output</h3>
              <textarea id="caseEditorOutput" spellcheck="false"></textarea>
            </label>
            <div class="case-editor-actions">
              <button id="cancelCaseEditor" class="secondary">Cancel</button>
              <button id="saveCaseEditor">Save</button>
            </div>
          </div>
        </div>
        <div id="resultsMount">${resultsHtml}</div>
      </div>
    </div>
    <div id="randomView" class="view-panel random-panel" ${isRandomView ? '' : 'hidden'}>
      <div class="random-picker">
        <div class="random-picker-head">
          <h2>Random Test</h2>
        </div>
        ${randomFiles.length > 0 ? `
          <div class="random-fields">
            <label class="random-field">
              <span>Actual</span>
              <select id="randomActual">${randomOptionsHtml}</select>
            </label>
            <label class="random-field">
              <span>Expected</span>
              <select id="randomExpected">${randomOptionsHtml}</select>
            </label>
            <label class="random-field random-check-field">
              <span></span>
              <span>
                <label class="check-row">
                  <input id="randomExpectedEnabled" type="checkbox" ${randomExpectedEnabled ? 'checked' : ''}>
                  <span>Use expected output command</span>
                </label>
              </span>
            </label>
            <label class="random-field">
              <span>Generator</span>
              <select id="randomGenerator">${randomOptionsHtml}</select>
            </label>
          </div>
          <div class="random-actions">
            <button id="randomRun">Run Random Test</button>
          </div>
        ` : `
          <div class="random-empty">No runnable files found under <code>${escapeHtml(data.rootDir)}</code>.</div>
        `}
      </div>
    </div>
    <div id="runView" class="view-panel" data-terminal-view-id="${Number(data.terminalViewId) || 0}" ${isRunView ? '' : 'hidden'}>
      <p id="terminalStatus" class="terminal-status" role="status">Starting terminal…</p>
      <div id="terminalMount" class="terminal-host" aria-label="Interactive terminal"></div>
    </div>
    <div class="output view-panel" ${isRunView ? 'hidden' : ''}>
      <h3>Run Output</h3>
      <pre id="output">${linkifyDiagnostics(formatDisplayedOutput(data.output || ''))}</pre>
    </div>
  </main>
  <script>
    const vscode = acquireVsCodeApi();
    const savedState = vscode.getState() || {};
    const errorJudgeEnabled = document.getElementById('errorJudgeEnabled');
    const errorTolerance = document.getElementById('errorTolerance');
    const ignoreSpacesEnabled = document.getElementById('ignoreSpacesEnabled');
    const nimReleaseEnabled = document.getElementById('nimReleaseEnabled');
    const cppFastEnabled = document.getElementById('cppFastEnabled');
    const tleLimit = document.getElementById('tleLimit');
    const mleLimit = document.getElementById('mleLimit');
    const layoutToggle = document.getElementById('layoutToggle');
    const showTestView = document.getElementById('showTestView');
    const showRandomView = document.getElementById('showRandomView');
    const showRunView = document.getElementById('showRunView');
    const randomActual = document.getElementById('randomActual');
    const randomExpected = document.getElementById('randomExpected');
    const randomExpectedEnabled = document.getElementById('randomExpectedEnabled');
    const randomGenerator = document.getElementById('randomGenerator');
    const randomRun = document.getElementById('randomRun');
    let stackedLayout = savedState.stackedLayout === true;
    let currentView = ${isRandomView ? "'random'" : (isRunView ? "'run'" : "'tests'")};
    function saveViewState() {
      vscode.setState(Object.assign({}, vscode.getState() || {}, {
        stackedLayout
      }));
    }
    function applyLayoutMode() {
      document.body.classList.toggle('layout-stacked', stackedLayout);
      layoutToggle.textContent = stackedLayout ? 'Columns' : 'Stack';
      layoutToggle.title = stackedLayout ? 'Show case panes in columns' : 'Stack case panes vertically';
    }
    function currentOptions() {
      return {
        errorJudgeEnabled: errorJudgeEnabled.checked,
        errorTolerance: errorTolerance.value || '1e-6',
        ignoreSpacesEnabled: ignoreSpacesEnabled.checked,
        nimReleaseEnabled: nimReleaseEnabled ? nimReleaseEnabled.checked : undefined,
        cppFastEnabled: cppFastEnabled ? cppFastEnabled.checked : undefined,
        tleLimit: tleLimit.value || '2',
        mleLimit: mleLimit.value || '1024',
        excludedTestCases: Array.from(document.querySelectorAll('[data-case-select]'))
          .filter((checkbox) => !checkbox.checked)
          .map((checkbox) => checkbox.getAttribute('data-case-select'))
      };
    }
    function randomSelection() {
      return {
        actual: randomActual ? randomActual.value : '',
        expected: randomExpected ? randomExpected.value : '',
        expectedEnabled: randomExpectedEnabled ? randomExpectedEnabled.checked : true,
        generator: randomGenerator ? randomGenerator.value : ''
      };
    }
    for (const control of [randomActual, randomExpected, randomExpectedEnabled, randomGenerator]) {
      if (control) control.addEventListener('change', () => {
        vscode.postMessage(Object.assign({ command: 'setRandomSelection' }, randomSelection()));
      });
    }
    function syncRandomExpectedEnabled() {
      if (!randomExpected || !randomExpectedEnabled) {
        return;
      }
      randomExpected.disabled = !randomExpectedEnabled.checked;
    }
    function syncOptions() {
      errorTolerance.disabled = !errorJudgeEnabled.checked;
      errorTolerance.closest('.error-option').classList.toggle('hidden', !errorJudgeEnabled.checked);
      vscode.postMessage(Object.assign({ command: 'setOjOptions' }, currentOptions()));
    }
    function runRandomTest() {
      vscode.postMessage(Object.assign({ command: 'runRandomTests' }, randomSelection()));
    }
    if (randomActual) {
      randomActual.value = ${JSON.stringify(randomActual)};
    }
    if (randomExpected) {
      randomExpected.value = ${JSON.stringify(randomExpected)};
    }
    if (randomExpectedEnabled) {
      randomExpectedEnabled.checked = ${randomExpectedEnabled ? 'true' : 'false'};
      randomExpectedEnabled.addEventListener('change', syncRandomExpectedEnabled);
      syncRandomExpectedEnabled();
    }
    if (randomGenerator) {
      randomGenerator.value = ${JSON.stringify(randomGenerator)};
    }
    showTestView.addEventListener('click', () => {
      currentView = 'tests';
      vscode.postMessage(Object.assign({ command: 'showTestView' }, randomSelection()));
    });
    showRandomView.addEventListener('click', () => {
      currentView = 'random';
      vscode.postMessage(Object.assign({ command: 'showRandomView' }, randomSelection()));
    });
    showRunView.addEventListener('click', () => {
      currentView = 'run';
      vscode.postMessage(Object.assign({ command: 'showRunView' }, randomSelection()));
    });
    document.getElementById('run').addEventListener('click', () => {
      if (currentView === 'random') {
        runRandomTest();
      } else if (currentView === 'run') {
        vscode.postMessage({ command: 'runFile' });
      } else {
        vscode.postMessage(Object.assign({ command: 'run' }, currentOptions()));
      }
    });
    if (randomRun) {
      randomRun.addEventListener('click', runRandomTest);
    }
    document.getElementById('stop').addEventListener('click', () => vscode.postMessage({ command: currentView === 'run' ? 'stopTerminal' : 'stop' }));
    layoutToggle.addEventListener('click', () => {
      stackedLayout = !stackedLayout;
      applyLayoutMode();
      saveViewState();
    });
    document.getElementById('refresh').addEventListener('click', () => vscode.postMessage(Object.assign({ command: 'refresh' }, currentOptions())));
    document.getElementById('addCase').addEventListener('click', () => vscode.postMessage({ command: 'requestAddCase' }));
    document.getElementById('cancelCaseEditor').addEventListener('click', () => hideCaseEditor());
    document.getElementById('saveCaseEditor').addEventListener('click', () => {
      if (caseEditorMode !== 'edit' && !caseEditorName.value.trim()) {
        caseEditorName.focus();
        return;
      }
      vscode.postMessage({
        command: 'saveCase',
        mode: caseEditorMode,
        originalName: caseEditorOriginalName,
        caseName: caseEditorName.value,
        input: caseEditorInput.value,
        output: caseEditorOutput.value
      });
      hideCaseEditor();
    });
    errorJudgeEnabled.addEventListener('change', syncOptions);
    ignoreSpacesEnabled.addEventListener('change', syncOptions);
    if (nimReleaseEnabled) nimReleaseEnabled.addEventListener('change', syncOptions);
    if (cppFastEnabled) cppFastEnabled.addEventListener('change', syncOptions);
    errorTolerance.addEventListener('change', syncOptions);
    tleLimit.addEventListener('change', syncOptions);
    mleLimit.addEventListener('change', syncOptions);
    errorTolerance.addEventListener('input', () => {
      errorTolerance.disabled = !errorJudgeEnabled.checked;
      errorTolerance.closest('.error-option').classList.toggle('hidden', !errorJudgeEnabled.checked);
    });
    document.querySelectorAll('[data-case-select]').forEach((checkbox) => {
      checkbox.addEventListener('click', (event) => event.stopPropagation());
      checkbox.addEventListener('change', syncOptions);
    });
    document.getElementById('selectAllCases').addEventListener('click', () => {
      document.querySelectorAll('[data-case-select]').forEach((checkbox) => {
        checkbox.checked = true;
      });
      syncOptions();
    });
    document.getElementById('selectNoCases').addEventListener('click', () => {
      document.querySelectorAll('[data-case-select]').forEach((checkbox) => {
        checkbox.checked = false;
      });
      syncOptions();
    });
    document.querySelectorAll('[data-run-case]').forEach((button) => {
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        vscode.postMessage({
          command: 'runCase',
          caseName: button.getAttribute('data-run-case'),
          terminal: event.shiftKey === true
        });
      });
    });
    document.querySelectorAll('[data-edit-case]').forEach((button) => {
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        vscode.postMessage({
          command: 'requestEditCase',
          caseName: button.getAttribute('data-edit-case')
        });
      });
    });
    document.querySelectorAll('[data-delete-case]').forEach((button) => {
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        vscode.postMessage({
          command: 'requestDeleteCase',
          caseName: button.getAttribute('data-delete-case')
        });
      });
    });
    function bindOpenLinks(root) {
      root.querySelectorAll('[data-open-file]').forEach((link) => {
        link.addEventListener('click', (event) => {
          event.preventDefault();
          vscode.postMessage({
            command: 'openLocation',
            filePath: link.getAttribute('data-open-file'),
            line: link.getAttribute('data-open-line')
          });
        });
      });
    }
    bindOpenLinks(document);
    const output = document.getElementById('output');
    const resultsMount = document.getElementById('resultsMount');
    const status = document.getElementById('status');
    const runButton = document.getElementById('run');
    const caseEditor = document.getElementById('caseEditor');
    const caseEditorTitle = document.getElementById('caseEditorTitle');
    const caseEditorName = document.getElementById('caseEditorName');
    const caseEditorInput = document.getElementById('caseEditorInput');
    const caseEditorOutput = document.getElementById('caseEditorOutput');
    let caseEditorMode = 'add';
    let caseEditorOriginalName = '';
    let followOutput = true;
    function hideCaseEditor() {
      caseEditor.hidden = true;
      caseEditorMode = 'add';
      caseEditorOriginalName = '';
      caseEditorName.value = '';
      caseEditorName.disabled = false;
      caseEditorInput.value = '';
      caseEditorOutput.value = '';
    }
    function showCaseEditor(message) {
      caseEditorMode = message.mode === 'edit' ? 'edit' : 'add';
      caseEditorOriginalName = message.caseName || '';
      caseEditor.hidden = false;
      caseEditorTitle.textContent = caseEditorMode === 'edit' ? 'Edit Test Case' : 'Add Test Case';
      caseEditorName.value = message.caseName || '';
      caseEditorName.disabled = caseEditorMode === 'edit';
      caseEditorInput.value = message.input || '';
      caseEditorOutput.value = message.output || '';
      requestAnimationFrame(() => {
        (caseEditorMode === 'edit' ? caseEditorInput : caseEditorName).focus();
        caseEditor.scrollIntoView({ block: 'nearest' });
      });
    }
    function isOutputNearBottom() {
      const threshold = 24;
      return output.scrollHeight - output.scrollTop - output.clientHeight <= threshold;
    }
    function focusOutput() {
      requestAnimationFrame(() => {
        output.scrollTop = output.scrollHeight;
      });
    }
    output.addEventListener('scroll', () => {
      followOutput = isOutputNearBottom();
    });
    function preserveViewport(update) {
      const headerBottom = document.querySelector('header').getBoundingClientRect().bottom;
      const anchor = Array.from(document.querySelectorAll('[data-result-case], .output'))
        .find((element) => {
          const rect = element.getBoundingClientRect();
          return rect.bottom > headerBottom && rect.top < window.innerHeight;
        });
      const top = anchor ? anchor.getBoundingClientRect().top : 0;
      const scrollY = window.scrollY;
      update();
      if (anchor && anchor.isConnected) {
        window.scrollBy(0, anchor.getBoundingClientRect().top - top);
      } else {
        window.scrollTo(0, scrollY);
      }
    }
    function updateCaseResults(html, running) {
      const template = document.createElement('template');
      template.innerHTML = html;
      const nextResults = template.content.querySelector('.results');
      const currentResults = resultsMount.querySelector('.results');
      if (!nextResults || !currentResults) {
        return;
      }
      currentResults.className = nextResults.className;
      currentResults.querySelector('.results-summary').textContent =
        nextResults.querySelector('.results-summary').textContent;
      currentResults.querySelector('.results-max-metrics').innerHTML =
        nextResults.querySelector('.results-max-metrics').innerHTML;
      const nextCases = new Map(Array.from(template.content.querySelectorAll('[data-result-case]'))
        .map((element) => [element.getAttribute('data-result-case'), element]));
      resultsMount.querySelectorAll('[data-result-case]').forEach((element) => {
        const next = nextCases.get(element.getAttribute('data-result-case'));
        if (!next) {
          return;
        }
        element.className = next.className;
        element.querySelectorAll('[data-result-part]').forEach((part) => {
          const key = part.getAttribute('data-result-part');
          const nextPart = next.querySelector('[data-result-part="' + key + '"]');
          // Keep the previous space while waiting for fresh output, even when
          // compilation or an earlier case takes a while.
          if (running && key !== 'verdict') {
            part.style.minHeight = part.getBoundingClientRect().height + 'px';
          } else {
            part.style.minHeight = '';
          }
          part.className = nextPart.className;
          if (part.innerHTML !== nextPart.innerHTML) {
            part.innerHTML = nextPart.innerHTML;
            bindOpenLinks(part);
          }
        });
      });
    }
    window.addEventListener('message', (event) => {
      const message = event.data;
      if (!message) {
        return;
      }
      if (message.command === 'updateNimRelease' && nimReleaseEnabled) {
        nimReleaseEnabled.checked = message.enabled === true;
      }
      if (message.command === 'updateCppFast' && cppFastEnabled) {
        cppFastEnabled.checked = message.enabled === true;
      }
      if (message.command === 'updateOutput') {
        const shouldStick = message.focusOutput || followOutput || isOutputNearBottom();
        preserveViewport(() => {
          const running = message.status === 'running';
          output.style.minHeight = running ? output.getBoundingClientRect().height + 'px' : '';
          if (typeof message.outputHtml === 'string') {
            output.innerHTML = message.outputHtml;
            bindOpenLinks(output);
          } else {
            output.textContent = message.output || '';
          }
          status.className = 'status ' + (message.status || 'idle');
          status.textContent = message.statusText || '';
          runButton.textContent = running && currentView === 'tests' ? 'Running' : (currentView === 'random' ? 'Random' : 'Run');
          if (typeof message.resultsHtml === 'string') {
            updateCaseResults(message.resultsHtml, running);
          }
        });
        if (shouldStick) {
          focusOutput();
        }
      }
      if (message.command === 'updateResults') {
        preserveViewport(() => updateCaseResults(message.html || '', message.status === 'running'));
      }
      if (message.command === 'openCaseEditor') {
        showCaseEditor(message);
      }
    });
    if (${data.focusOutput ? 'true' : 'false'}) {
      focusOutput();
    }
    applyLayoutMode();
  </script>
  ${data.terminalAssets ? `
  <script src="${escapeHtml(data.terminalAssets.script)}"></script>
  <script src="${escapeHtml(data.terminalAssets.fit)}"></script>
  <script src="${escapeHtml(data.terminalAssets.client)}"></script>` : ''}
</body>
</html>`;
}

function pickRandomDefault(value, files, predicate) {
  if (value && files.some((item) => samePath(item.filePath, value))) {
    return value;
  }

  const fallback = files.find(predicate);
  return fallback ? fallback.filePath : '';
}

function getConfig(key) {
  return vscode.workspace.getConfiguration('ojRunner').get(key);
}

function isDirectory(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch (_error) {
    return false;
  }
}

function samePath(a, b) {
  return path.resolve(a) === path.resolve(b);
}

function isInsideDir(filePath, dirPath) {
  const relative = path.relative(path.resolve(dirPath), path.resolve(filePath));
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function verdictClass(verdict) {
  const value = String(verdict || '').toLowerCase();
  if (value === 'ac') {
    return 'ac';
  }
  if (value === 'running') {
    return 'running';
  }
  return value || 'failure';
}

function trimTrailingNewline(value) {
  return String(value).replace(/\n+$/, '');
}

function linkifyDiagnostics(value) {
  const pattern = /((?:\/[^()\r\n:]+)+)\((\d+)(?:,\s*\d+)?\)/g;
  let html = '';
  let lastIndex = 0;
  let match;

  while ((match = pattern.exec(value)) !== null) {
    html += escapeHtml(value.slice(lastIndex, match.index));
    const fullText = match[0];
    const filePath = match[1];
    const line = match[2];
    html += `<a href="#" class="diagnostic-link" data-open-file="${escapeHtml(filePath)}" data-open-line="${escapeHtml(line)}">${escapeHtml(fullText)}</a>`;
    lastIndex = pattern.lastIndex;
  }

  html += escapeHtml(value.slice(lastIndex));
  return html;
}

function isRunnerNoise(line) {
  return /^oj exited with code -?\d+/.test(line) ||
    /^bash: initialize_job_control:/.test(line);
}

function parseTimeSeconds(value) {
  const match = String(value || '').match(/([0-9]+(?:\.[0-9]+)?)/);
  return match ? Number(match[1]) : undefined;
}

function formatTimeMs(seconds) {
  if (typeof seconds !== 'number' || Number.isNaN(seconds)) {
    return '';
  }
  return `${Math.floor(seconds * 1000)} ms`;
}

function parseMemoryMb(value) {
  const match = String(value || '').match(/([0-9]+(?:\.[0-9]+)?)\s*([KMGT]?B)?/i);
  if (!match) {
    return undefined;
  }

  const amount = Number(match[1]);
  const unit = (match[2] || 'MB').toUpperCase();
  if (unit === 'KB') {
    return amount / 1024;
  }
  if (unit === 'GB') {
    return amount * 1024;
  }
  if (unit === 'TB') {
    return amount * 1024 * 1024;
  }
  return amount;
}

function formatMemoryMb(memoryMb) {
  if (typeof memoryMb !== 'number' || Number.isNaN(memoryMb)) {
    return '';
  }
  const truncated = Math.floor(memoryMb * 1000) / 1000;
  return `${truncated.toFixed(3)} MB`;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

module.exports = {
  activate,
  deactivate
};
