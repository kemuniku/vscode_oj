'use strict';

const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

let panelState;
let currentRun;
let currentRunId = 0;
let extensionContext;
let testWatcher;
let currentRunCleanup;
let outputUpdateTimer;
let liveResultsTimer;
const maxCachedOutputBytes = 2 * 1024 * 1024;
const maxDisplayedOutputBytes = 256 * 1024;
const outputUpdateIntervalMs = 100;
const liveResultsIntervalMs = 1000;
const maxEditableCaseBytes = 1024 * 1024;

function activate(context) {
  extensionContext = context;
  context.subscriptions.push(
    vscode.commands.registerCommand('ojRunner.openPanel', () => openPanel(context)),
    vscode.commands.registerCommand('ojRunner.runTests', () => runTestsFromCommand(context)),
    vscode.commands.registerCommand('ojRunner.refresh', () => refreshPanel()),
    vscode.window.onDidChangeActiveTextEditor((editor) => syncPanelToEditor(editor))
  );
}

function deactivate() {
  if (currentRun) {
    currentRun.kill();
  }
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
      if (message.command === 'stop') {
        stopRun();
      }
      if (message.command === 'setOjOptions') {
        updateOjOptions(message);
      }
      if (message.command === 'runCase') {
        await runCaseInOutput(message.caseName);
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

    panel.onDidDispose(() => {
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
      tleLimit: '2',
      mleLimit: '1024',
      excludedTestCases: [],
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
  if (!panelState || !panelState.target) {
    vscode.window.showWarningMessage('Open the OJ Runner panel for a source file first.');
    return;
  }

  const target = panelState.target;
  if (!(await ensureFileSaved(target.filePath))) {
    return;
  }
  const plan = buildExecutionPlan(target.filePath);
  if (!plan) {
    vscode.window.showWarningMessage('No ojRunner.commandTemplates entry exists for this file type.');
    return;
  }

  const testCase = readCases(target.testDir).find((item) => item.name === caseName);
  if (!testCase) {
    vscode.window.showWarningMessage(`Test case not found: ${caseName}`);
    return;
  }

  stopRun();
  const runId = beginRun('');
  const quietOutput = true;
  compileIfNeeded(plan, target, runId, () => {
    const run = createCaseRun(plan.runCommand, testCase.inputPath);
    spawnManagedRun(run, target, runId, 'case', { quietOutput });
  }, { quietOutput });
}

function beginRun(initialOutput) {
  panelState.rawOutput = initialOutput;
  panelState.output = formatDisplayedOutput(panelState.rawOutput);
  panelState.status = 'running';
  panelState.focusOutput = false;
  renderPanel();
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

  setPanelTarget(target, false);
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

  const selectedTestDir = prepareSelectedTestDir(target, cases, selectedCases);
  currentRunCleanup = selectedTestDir.cleanup;
  const runId = beginRun('');
  compileIfNeeded(plan, target, runId, () => {
    const run = createOjRun(plan.runCommand, options, selectedTestDir.testDir);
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
    cleanupRunArtifacts();
    panelState.liveResults = false;
    clearLiveResultsTimer();
    finishRun(code === 0 ? 'passed' : 'failed');
  });
}

function createOjRun(command, options, testDir) {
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
      displayCommand: `${displayCommand}  # via ${shellConfig.shellPath} ${shellConfig.shellArgs.join(' ')}`
    };
  }

  return {
    executable: ojExecutable,
    args: ojArgs,
    displayCommand: [ojExecutable].concat(ojArgs).join(' ')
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
  const signature = {
    filePath: path.resolve(filePath),
    ext,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    version: 1
  };
  const previous = readJsonFile(metaPath);
  const cacheHit = fs.existsSync(exePath) && JSON.stringify(previous) === JSON.stringify(signature);

  return {
    runCommand: shellQuote(exePath),
    compileCommand: getCompileCommand(filePath, ext, exePath),
    cacheHit,
    metaPath,
    signature
  };
}

function getCompileCommand(filePath, ext, exePath) {
  if (ext === 'nim') {
    return `nim c --hints:off -d:debug --out:${shellQuote(exePath)} ${shellQuote(filePath)}`;
  }
  return `g++ -std=gnu++17 -O2 -Wall ${shellQuote(filePath)} -o ${shellQuote(exePath)}`;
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
    writeJsonFile(plan.metaPath, plan.signature);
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
    panelState.errorJudgeEnabled = options.errorJudgeEnabled;
    panelState.errorTolerance = options.errorTolerance;
    panelState.ignoreSpacesEnabled = options.ignoreSpacesEnabled;
    panelState.tleLimit = options.tleLimit;
    panelState.mleLimit = options.mleLimit;
    panelState.excludedTestCases = options.excludedTestCases;
    panelState.output = result.output;
    panelState.rawOutput = result.output;
    panelState.status = result.status;
  }

  ensureTestWatcher(target);

  if (!changed && clearOutput) {
    panelState.output = '';
    panelState.rawOutput = '';
    panelState.status = 'idle';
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
    status: 'idle'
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
    status: typeof saved.status === 'string' ? saved.status : defaults.status
  };
}

function saveProblemResult(target, result) {
  if (!extensionContext || !target) {
    return;
  }

  extensionContext.workspaceState.update(problemResultKey(target), {
    output: trimCachedOutput(result.output || ''),
    status: result.status || 'idle'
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

  const headBytes = 64 * 1024;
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
    renderPanel();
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

  const resultsHtml = panelState.liveResults ? buildCurrentResultsHtml() : undefined;
  panelState.panel.webview.postMessage({
    command: 'updateOutput',
    output: panelState.output || '',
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
    html: buildCurrentResultsHtml()
  });
}

function buildCurrentResultsHtml() {
  if (!panelState || !panelState.target) {
    return '';
  }

  const cases = readCases(panelState.target.testDir);
  const results = parseOjOutput(panelState.rawOutput || panelState.output || '');
  const sampleByName = new Map(cases.map((testCase) => [testCase.name, testCase]));
  return buildResultsHtml(results, sampleByName, panelState.status || 'idle');
}

function renderPanel() {
  if (!panelState || !panelState.panel) {
    return;
  }
  const target = panelState.target;
  const cases = readCases(target.testDir);
  const command = buildRunCommand(target.filePath);

  panelState.panel.title = `OJ: ${path.basename(target.filePath)}`;
  panelState.panel.webview.html = getHtml({
    filePath: target.filePath,
    rootDir: target.rootDir,
    testDir: target.testDir,
    cases,
    command,
    output: panelState.output || '',
    rawOutput: panelState.rawOutput || panelState.output || '',
    status: panelState.status || 'idle',
    focusOutput: panelState.focusOutput === true,
    errorJudgeEnabled: panelState.errorJudgeEnabled === true,
    errorTolerance: panelState.errorTolerance || '1e-6',
    ignoreSpacesEnabled: panelState.ignoreSpacesEnabled === true,
    tleLimit: panelState.tleLimit || '2',
    mleLimit: panelState.mleLimit || '1024',
    excludedTestCases: panelState.excludedTestCases || []
  });
  panelState.focusOutput = false;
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

function readFilePreview(filePath) {
  const maxBytes = 100 * 1024;
  const size = fs.statSync(filePath).size;
  const bytesToRead = Math.min(size, maxBytes);
  const buffer = Buffer.alloc(bytesToRead);
  const fd = fs.openSync(filePath, 'r');

  try {
    const bytesRead = fs.readSync(fd, buffer, 0, bytesToRead, 0);
    const suffix = size > maxBytes ? '\n... truncated ...' : '';
    return buffer.slice(0, bytesRead).toString('utf8') + suffix;
  } finally {
    fs.closeSync(fd);
  }
}

function buildRunCommand(filePath) {
  const ext = path.extname(filePath).replace(/^\./, '');
  const templates = getConfig('commandTemplates') || {};
  const template = templates[ext];
  if (!template) {
    return undefined;
  }

  const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
  const values = {
    file: filePath,
    fileDir: path.dirname(filePath),
    fileBasename: path.basename(filePath),
    fileBasenameNoExt: path.basename(filePath, path.extname(filePath)),
    workspaceFolder: workspaceFolder ? workspaceFolder.uri.fsPath : path.dirname(filePath)
  };

  return template.replace(/\$\{([^}]+)\}/g, (_, key) => values[key] || '');
}

function isRunnableFile(filePath) {
  const ext = path.extname(filePath).replace(/^\./, '');
  const templates = getConfig('commandTemplates') || {};
  return Boolean(ext && templates[ext]);
}

function parseOjOutput(output) {
  const lines = String(output || '').split(/\r?\n/);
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
    if (caseMatch && isOjCaseInfo(caseMatch[1])) {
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

function resultDetailHtml(testCase, sampleCase) {
  const className = verdictClass(testCase.verdict);
  const input = (sampleCase && sampleCase.input) || testCase.input || '';
  const expected = (sampleCase && sampleCase.output) || testCase.expected || '';
  const output = testCase.output || (className === 'ac' ? '(oj did not print output for AC; it matched expected)' : '');
  const row = `
    <span class="verdict ${escapeHtml(className)}">${escapeHtml(testCase.verdict)}</span>
    <span class="result-name">
      <span>${escapeHtml(testCase.name)}</span>
      ${testCase.ignoreSpacesHint ? '<span class="hint-badge">-S may AC</span>' : ''}
    </span>
    <span class="result-time ${testCase.timeSeconds >= 1 ? 'metric-warn' : ''}">${escapeHtml(testCase.timeDisplay || '')}</span>
    <span class="result-memory ${testCase.memoryMb >= 500 ? 'metric-warn' : ''}">${escapeHtml(testCase.memoryDisplay || '')}</span>
  `;
  const warningText = testCase.warning
    ? (testCase.ignoreSpacesHint ? 'This case may pass with Ignore spaces (-S).' : testCase.warning)
    : testCase.verdictDetail;
  const warningHtml = warningText
    ? `<div class="result-warning">${escapeHtml(warningText)}</div>`
    : '';
  const diagnosticsHtml = testCase.diagnostics
    ? `
      <div class="diagnostics">
        <h3>Error Output</h3>
        <pre>${linkifyDiagnostics(trimTrailingNewline(testCase.diagnostics))}</pre>
      </div>
    `
    : '';

  return `
    <details class="result-detail ${escapeHtml(className)}" ${className !== 'ac' ? 'open' : ''}>
      <summary class="result-summary">${row}</summary>
      ${warningHtml}
      ${diagnosticsHtml}
      <div class="diff-grid">
        <section>
          <h3>Input</h3>
          <pre>${escapeHtml(trimTrailingNewline(input))}</pre>
        </section>
        <section>
          <h3>Output</h3>
          <pre class="${className === 'ac' && !testCase.output ? 'muted-pre' : ''}">${escapeHtml(trimTrailingNewline(output))}</pre>
        </section>
        <section>
          <h3>Expected</h3>
          <pre>${escapeHtml(trimTrailingNewline(expected))}</pre>
        </section>
      </div>
    </details>
  `;
}

function buildResultsHtml(results, sampleByName, status) {
  if (!results.hasResults) {
    return '';
  }

  const statusText = statusLabel(status);
  return `
    <div class="results ${escapeHtml(results.summary ? results.summary.kind : status)}">
      <div class="results-head">
        <h2>Results</h2>
        <span class="results-summary">${escapeHtml(results.summary ? results.summary.text : statusText)}</span>
      </div>
      <div class="result-list">
        ${results.cases.map((testCase) => `
          ${resultDetailHtml(testCase, sampleByName.get(testCase.name))}
        `).join('')}
      </div>
    </div>
  `;
}

function getHtml(data) {
  const results = parseOjOutput(data.rawOutput || data.output);
  const resultByName = new Map(results.cases.map((testCase) => [testCase.name, testCase]));
  const sampleByName = new Map(data.cases.map((testCase) => [testCase.name, testCase]));
  const excludedTestCases = Array.isArray(data.excludedTestCases) ? data.excludedTestCases : [];
  const statusText = statusLabel(data.status);

  const casesHtml = data.cases.length > 0
    ? data.cases.map((testCase, index) => {
      const result = resultByName.get(testCase.name);
      const verdict = result ? result.verdict : '';
      const resultClass = result ? verdictClass(result.verdict) : '';
      const selected = !excludedTestCases.includes(testCase.name);
      return `
      <details class="case" open>
        <summary>
          <span class="case-title">
            <label class="case-select" title="Run this case when pressing the main Run button">
              <input type="checkbox" data-case-select="${escapeHtml(testCase.name)}" ${selected ? 'checked' : ''}>
            </label>
            <span>${escapeHtml(testCase.name)}</span>
            ${verdict ? `<span class="verdict ${escapeHtml(resultClass)}">${escapeHtml(verdict)}</span>` : ''}
          </span>
          <span class="case-actions">
            <small>${escapeHtml(testCase.inputName)}${testCase.outputName ? ` / ${escapeHtml(testCase.outputName)}` : ''}</small>
            <button class="case-edit secondary" data-edit-case="${escapeHtml(testCase.name)}" title="Edit this test case">Edit</button>
            <button class="case-delete secondary" data-delete-case="${escapeHtml(testCase.name)}" title="Delete this test case">Delete</button>
            <button class="case-run" data-run-case="${escapeHtml(testCase.name)}" title="Run this case and show output below">Run</button>
          </span>
        </summary>
        <div class="case-grid">
          <section>
            <h3>Input</h3>
            <pre>${escapeHtml(testCase.input)}</pre>
          </section>
          <section>
            <h3>Expected Output</h3>
            <pre>${escapeHtml(testCase.output || '(no .out file)')}</pre>
          </section>
        </div>
      </details>
    `;
    }).join('')
    : `<div class="empty">No test cases found in <code>${escapeHtml(data.testDir)}</code>.</div>`;

  const resultsHtml = buildResultsHtml(results, sampleByName, data.status);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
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
      grid-template-columns: auto minmax(0, 1fr) auto auto;
      gap: 8px;
      align-items: center;
      justify-content: initial;
      padding: 9px 10px;
      background: var(--vscode-editor-background);
      min-height: 38px;
    }
    .result-summary::marker { color: var(--muted); }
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
      .case-grid { grid-template-columns: 1fr; }
      .diff-grid { grid-template-columns: 1fr; }
      section { border-right: 0; border-bottom: 1px solid var(--border); }
      section:last-child { border-bottom: 0; }
    }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>${escapeHtml(path.basename(data.filePath))}</h1>
      <div class="meta">${escapeHtml(data.rootDir)}</div>
    </div>
    <div class="actions">
      <span id="status" class="status ${escapeHtml(data.status)}">${escapeHtml(statusText)}</span>
      <button id="run">${data.status === 'running' ? 'Running' : 'Run'}</button>
      <button id="stop" class="secondary">Stop</button>
      <button id="refresh" class="secondary">Refresh</button>
    </div>
  </header>
  <main>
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
    <div id="resultsMount">${resultsHtml}</div>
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
      ${casesHtml}
    </div>
    <div class="output">
      <h3>Run Output</h3>
      <pre id="output">${escapeHtml(data.output || '')}</pre>
    </div>
  </main>
  <script>
    const vscode = acquireVsCodeApi();
    const errorJudgeEnabled = document.getElementById('errorJudgeEnabled');
    const errorTolerance = document.getElementById('errorTolerance');
    const ignoreSpacesEnabled = document.getElementById('ignoreSpacesEnabled');
    const tleLimit = document.getElementById('tleLimit');
    const mleLimit = document.getElementById('mleLimit');
    function currentOptions() {
      return {
        errorJudgeEnabled: errorJudgeEnabled.checked,
        errorTolerance: errorTolerance.value || '1e-6',
        ignoreSpacesEnabled: ignoreSpacesEnabled.checked,
        tleLimit: tleLimit.value || '2',
        mleLimit: mleLimit.value || '1024',
        excludedTestCases: Array.from(document.querySelectorAll('[data-case-select]'))
          .filter((checkbox) => !checkbox.checked)
          .map((checkbox) => checkbox.getAttribute('data-case-select'))
      };
    }
    function syncOptions() {
      errorTolerance.disabled = !errorJudgeEnabled.checked;
      errorTolerance.closest('.error-option').classList.toggle('hidden', !errorJudgeEnabled.checked);
      vscode.postMessage(Object.assign({ command: 'setOjOptions' }, currentOptions()));
    }
    document.getElementById('run').addEventListener('click', () => vscode.postMessage(Object.assign({ command: 'run' }, currentOptions())));
    document.getElementById('stop').addEventListener('click', () => vscode.postMessage({ command: 'stop' }));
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
          caseName: button.getAttribute('data-run-case')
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
    window.addEventListener('message', (event) => {
      const message = event.data;
      if (!message) {
        return;
      }
      if (message.command === 'updateOutput') {
        const shouldStick = message.focusOutput || followOutput || isOutputNearBottom();
        output.textContent = message.output || '';
        status.className = 'status ' + (message.status || 'idle');
        status.textContent = message.statusText || '';
        runButton.textContent = message.status === 'running' ? 'Running' : 'Run';
        if (typeof message.resultsHtml === 'string') {
          resultsMount.innerHTML = message.resultsHtml;
          bindOpenLinks(resultsMount);
        }
        if (shouldStick) {
          focusOutput();
        }
      }
      if (message.command === 'updateResults') {
        resultsMount.innerHTML = message.html || '';
        bindOpenLinks(resultsMount);
      }
      if (message.command === 'openCaseEditor') {
        showCaseEditor(message);
      }
    });
    if (${data.focusOutput ? 'true' : 'false'}) {
      focusOutput();
    }
  </script>
</body>
</html>`;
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
  const pattern = /((?:\/[^()\s:]+)+)\((\d+)(?:,\s*\d+)?\)/g;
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

function isOjCaseInfo(value) {
  const text = String(value || '').trim();
  return Boolean(text) &&
    !text.startsWith('online-judge-tools') &&
    !text.startsWith('time:') &&
    !text.startsWith('memory:') &&
    !text.startsWith('memory usage:') &&
    !text.startsWith('peak memory:') &&
    !text.startsWith('slowest:') &&
    !text.startsWith('max memory:') &&
    !text.endsWith('cases found');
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
