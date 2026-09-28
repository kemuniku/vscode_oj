'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { fixturePath } = require('./helpers');

// Load internal functions without starting a VS Code extension host.
const filename = path.join(__dirname, '../src/extension.js');
const context = vm.createContext({
  require: (name) => name === 'vscode' ? {} : require(name.startsWith('.') ? path.resolve(path.dirname(filename), name) : name),
  module: { exports: {} },
  Buffer,
  process
});
vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
const { parseOjOutput, getHtml, buildCurrentResultsHtml } = context;

const startupLog = [
  '[INFO] GET: https://pypi.org/pypi/online-judge-tools/json',
  '[INFO] 200 OK',
  '[INFO] GET: https://pypi.org/pypi/online-judge-api-client/json',
  '[INFO] 200 OK',
  '[INFO] online-judge-tools 11.5.1 (+ online-judge-api-client 10.10.1)',
  '[INFO] 2 cases found'
].join('\n') + '\n';
const cases = ['sample-1', 'custom 日本語 case'].map((name) => ({
  name, inputName: `${name}.in`, outputName: `${name}.out`, input: '1\n', output: '2\n'
}));
const completedLog = startupLog + [
  '[INFO] sample-1',
  '[INFO] time: 0.012 sec',
  '[INFO] memory: 1.500 MB',
  '[SUCCESS] AC',
  '',
  '[INFO] custom 日本語 case',
  'Traceback: solution failed',
  '[INFO] time: 1.250 sec',
  '[INFO] memory: 512 MB',
  '[FAILURE] WA',
  'input:',
  '1',
  'output:',
  '3',
  'expected:',
  '2',
  '[WARNING] comparison may pass with ignore-spaces (-S)',
  '[INFO] slowest: 1.250 sec (custom 日本語 case)',
  '[INFO] max memory: 512 MB',
  '[FAILURE] test failed: 1 AC / 2 cases',
  'oj exited with code 1'
].join('\n');

test('PyPI and version logs never create results, including partial live output', () => {
  for (let end = 0; end <= startupLog.length; end++) {
    const results = parseOjOutput(startupLog.slice(0, end), cases);
    assert.equal(results.cases.length, 0);
    assert.equal(results.hasResults, false);
  }
  assert.equal(parseOjOutput('[INFO] a new informational message\n', cases).hasResults, false);
});

test('only a complete known case name starts a running result', () => {
  assert.equal(parseOjOutput(startupLog + '[INFO] sample-', cases).hasResults, false);
  const results = parseOjOutput(startupLog + '[INFO] sample-1\n', cases);
  assert.equal(results.cases.length, 1);
  assert.equal(results.cases[0].name, 'sample-1');
  assert.equal(results.cases[0].verdict, 'RUNNING');
  assert.equal(results.cases[0].diagnostics, '');
});

test('verdicts, metrics, diffs, diagnostics, and summary survive startup logs', () => {
  const results = parseOjOutput(completedLog, cases);
  assert.equal(results.cases.length, 2);
  const [ac, wa] = results.cases;
  assert.equal(ac.verdict, 'AC');
  assert.equal(ac.timeDisplay, '12 ms');
  assert.equal(ac.memoryDisplay, '1.500 MB');
  assert.equal(ac.diagnostics, '');
  assert.equal(wa.name, 'custom 日本語 case');
  assert.equal(wa.verdict, 'WA');
  assert.equal(wa.timeDisplay, '1250 ms');
  assert.equal(wa.memoryDisplay, '512.000 MB');
  assert.equal(wa.input, '1\n');
  assert.equal(wa.output, '3\n');
  assert.equal(wa.expected, '2\n');
  assert.equal(wa.diagnostics, 'Traceback: solution failed\n');
  assert.equal(wa.ignoreSpacesHint, true);
  assert.equal(results.summary.passed, 1);
  assert.equal(results.summary.total, 2);
});

test('informational logs between case events do not become error output', () => {
  const results = parseOjOutput('[INFO] sample-1\n' + startupLog + '[FAILURE] RE: exit code 1\n', cases);
  assert.equal(results.cases.length, 1);
  assert.equal(results.cases[0].verdict, 'RE');
  assert.equal(results.cases[0].verdictDetail, 'exit code 1');
  assert.equal(results.cases[0].diagnostics, '');
});

test('INFO text printed inside an output block remains visible', () => {
  const results = parseOjOutput([
    '[INFO] sample-1', '[FAILURE] WA', 'output:', '[INFO] message from solution',
    'expected:', '2', '[FAILURE] test failed: 0 AC / 1 cases'
  ].join('\n'), cases);
  assert.equal(results.cases[0].output, '[INFO] message from solution\n');
});

test('full panel and live results render only real test cases', (t) => {
  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oj-output-test-'));
  t.after(() => fs.rmSync(testDir, { recursive: true, force: true }));
  for (const item of cases) {
    fs.writeFileSync(path.join(testDir, item.inputName), item.input);
    fs.writeFileSync(path.join(testDir, item.outputName), item.output);
  }
  const data = {
    filePath: path.join(testDir, 'main.py'), rootDir: testDir, testDir,
    cases, rawOutput: completedLog, output: completedLog, status: 'failed'
  };
  context.testPanelState = { ...data, target: { testDir } };
  vm.runInContext('panelState = testPanelState;', context);
  for (const html of [getHtml(data), buildCurrentResultsHtml()]) {
    assert.equal((html.match(/class="result-detail /g) || []).length, 2);
    assert.doesNotMatch(html, /class="result-detail running"/);
  }
  assert.doesNotMatch(buildCurrentResultsHtml(), /pypi\.org|200 OK|online-judge-tools/);
  assert.match(getHtml(data), /pypi\.org/); // Raw logs are still available.
});

test('case panes and controls exist before running and are not duplicated after running', () => {
  for (const rawOutput of ['', completedLog]) {
    const html = getHtml({
      filePath: fixturePath('main.py'), rootDir: fixturePath(), testDir: fixturePath('test'),
      cases, rawOutput, status: rawOutput ? 'failed' : 'running',
      excludedTestCases: [cases[1].name]
    });
    assert.equal((html.match(/<details class="result-detail /g) || []).length, 2);
    assert.equal((html.match(/<h3>Input<\/h3>/g) || []).length, 3); // Two cases and the case editor.
    assert.equal((html.match(/<h3>Expected<\/h3>/g) || []).length, 2);
    assert.equal((html.match(/<button[^>]+data-run-case=/g) || []).length, 2);
    assert.equal((html.match(/<button[^>]+data-edit-case=/g) || []).length, 2);
    assert.equal((html.match(/<button[^>]+data-delete-case=/g) || []).length, 2);
    if (!rawOutput) {
      assert.match(html, />PENDING<\/span>/);
      assert.match(html, />SKIPPED<\/span>/);
    }
  }
});

test('starting and finishing a run update the existing webview without reloading it', (t) => {
  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oj-run-lifecycle-'));
  t.after(() => fs.rmSync(testDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(testDir, 'sample-1.in'), '1\n');
  const messages = [];
  context.testPanelState = {
    target: { testDir }, rawOutput: completedLog, status: 'failed',
    panel: { webview: {
      postMessage: (message) => messages.push(message),
      set html(_value) { assert.fail('The webview must not reload during a run'); }
    } }
  };
  vm.runInContext('panelState = testPanelState;', context);
  context.beginRun('');
  assert.equal(messages.at(-1).status, 'running');
  assert.equal(messages.at(-1).outputHtml, '');
  assert.match(messages.at(-1).resultsHtml, />PENDING<\/span>/);
  context.testPanelState.rawOutput = '[INFO] sample-1\n[SUCCESS] AC\n';
  context.finishRun('passed');
  assert.equal(messages.at(-1).status, 'passed');
  assert.match(messages.at(-1).resultsHtml, />AC<\/span>/);
  const diagnosticFile = fixturePath('main.nim');
  context.testPanelState.output = `${diagnosticFile}(12, 1) Error: <unexpected>\n`;
  context.updatePanelOutput();
  assert.ok(messages.at(-1).outputHtml.includes(`data-open-file="${context.escapeHtml(diagnosticFile)}" data-open-line="12"`));
  assert.match(messages.at(-1).outputHtml, /&lt;unexpected&gt;/);
});

test('large case files use a 4 KiB preview without modifying source data or splitting UTF-8', (t) => {
  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oj-preview-'));
  t.after(() => fs.rmSync(testDir, { recursive: true, force: true }));
  const content = '日😀'.repeat(100000) + '\nEND';
  for (const ext of ['in', 'out']) fs.writeFileSync(path.join(testDir, `sample-1.${ext}`), content);
  const [sample] = context.readCases(testDir);
  for (const preview of [sample.input, sample.output]) {
    assert.ok(Buffer.byteLength(preview) <= 4096 + Buffer.byteLength('\n... truncated ...'));
    assert.match(preview, /truncated/);
    assert.doesNotMatch(preview, /\ufffd|END/);
  }
  assert.equal(fs.readFileSync(sample.inputPath, 'utf8'), content);
  assert.equal(fs.readFileSync(sample.outputPath, 'utf8'), content);
  assert.equal(context.formatCasePreview('a'.repeat(4096)), 'a'.repeat(4096));
});

test('initial and live case panes cap large cached outputs and diagnostics as well as inputs', (t) => {
  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oj-large-results-'));
  t.after(() => fs.rmSync(testDir, { recursive: true, force: true }));
  const large = 'x'.repeat(200000);
  fs.writeFileSync(path.join(testDir, 'sample-1.in'), large);
  fs.writeFileSync(path.join(testDir, 'sample-1.out'), large);
  const rawOutput = `[INFO] sample-1\n${large}\n[FAILURE] WA\n[FAILURE] test failed: 0 AC / 1 cases\n`;
  const data = {
    filePath: fixturePath('main.py'), rootDir: testDir, cases: context.readCases(testDir),
    rawOutput, actualOutputs: { 'sample-1': large }, status: 'failed'
  };
  context.testPanelState = { ...data, target: { testDir } };
  vm.runInContext('panelState = testPanelState;', context);
  for (const html of [getHtml(data), buildCurrentResultsHtml()]) {
    const detail = html.match(/<details class="result-detail [\s\S]*?<\/details>/)[0];
    const previews = Array.from(detail.matchAll(/<pre[^>]*>([\s\S]*?)<\/pre>/g), (match) => match[1]);
    assert.equal(previews.length, 4);
    for (const preview of previews) {
      assert.ok(Buffer.byteLength(preview) < 4200);
      assert.match(preview, /truncated/);
    }
    assert.match(html, /0 AC \/ 1 cases/);
    assert.match(detail, />WA<\/span>/);
  }
});

test('initial and live Run Output cap old large logs while preserving their beginning and end', () => {
  const output = 'LOG_START\n' + 'x'.repeat(300000) + '\nLOG_END';
  const data = { filePath: fixturePath('main.py'), rootDir: fixturePath(), cases: [], output, status: 'idle' };
  const html = getHtml(data);
  const messages = [];
  context.testPanelState = { ...data, panel: { webview: { postMessage: (message) => messages.push(message) } } };
  vm.runInContext('panelState = testPanelState;', context);
  context.updatePanelOutput();
  for (const preview of [html.match(/<pre id="output">([\s\S]*?)<\/pre>/)[1], messages[0].outputHtml, messages[0].output]) {
    assert.ok(Buffer.byteLength(preview) < 33000);
    assert.match(preview, /^LOG_START/);
    assert.match(preview, /LOG_END$/);
    assert.match(preview, /output truncated/);
  }
});

test('Tests release checkbox is available only for Nim and reflects its saved value', () => {
  const data = { rootDir: fixturePath(), testDir: fixturePath('test'), cases: [], output: '', status: 'idle' };
  for (const ext of ['nim', 'cpp', 'py']) {
    for (const enabled of [false, true]) {
      const html = getHtml({ ...data, filePath: fixturePath(`main.${ext}`), nimReleaseEnabled: enabled });
      const checkbox = html.match(/<input id="nimReleaseEnabled"[^>]*>/);
      assert.equal(Boolean(checkbox), ext === 'nim');
      if (checkbox) assert.equal(checkbox[0].includes('checked'), enabled);
    }
  }
});

test('results header shows independent maxima and updates for partial and empty runs', () => {
  const samples = new Map(cases.map((item) => [item.name, item]));
  function header(log, status) {
    return context.buildResultsHtml(parseOjOutput(log, cases), samples, status)
      .match(/<div class="results-head">([\s\S]*?)<\/div>/)[1];
  }
  const completed = header(completedLog.replace('memory: 1.500 MB', 'memory: 1 GB'), 'failed');
  assert.match(completed, /1 AC \/ 2 cases/);
  assert.match(completed, /Max time: 1250 ms/);
  assert.match(completed, /Max memory: 1024.000 MB/);
  const partial = header('[INFO] sample-1\n[INFO] time: 0.000 sec\n', 'running');
  assert.match(partial, /Max time: 0 ms/);
  assert.match(partial, /Max memory: —/);
  const empty = header('', 'running');
  assert.match(empty, /Max time: —/);
  assert.match(empty, /Max memory: —/);
});

test('Fast checkbox is available only for C++ and reflects its saved value', () => {
  const data = { rootDir: fixturePath(), testDir: fixturePath('test'), cases: [], output: '', status: 'idle' };
  for (const ext of ['nim', 'cpp', 'cxx', 'cc', 'py']) {
    for (const enabled of [false, true]) {
      const html = getHtml({ ...data, filePath: fixturePath(`main.${ext}`), cppFastEnabled: enabled });
      const checkbox = html.match(/<input id="cppFastEnabled"[^>]*>/);
      assert.equal(Boolean(checkbox), ['cpp', 'cxx', 'cc'].includes(ext));
      if (checkbox) assert.equal(checkbox[0].includes('checked'), enabled);
    }
  }
});
