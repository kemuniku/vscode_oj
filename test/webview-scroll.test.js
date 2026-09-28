'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { fixturePath } = require('./helpers');
const { chromium } = require('playwright');

const context = vm.createContext({
  require: (name) => name === 'vscode' ? {} : require(name.startsWith('.') ? path.resolve(__dirname, '../src', name) : name),
  module: { exports: {} }, Buffer, process
});
const filename = path.join(__dirname, '../src/extension.js');
vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
const cases = Array.from({ length: 10 }, (_, index) => ({
  name: `sample-${index + 1}`, inputName: `sample-${index + 1}.in`,
  outputName: `sample-${index + 1}.out`, input: '1\n2\n', output: '3\n'
}));
const longLog = cases.map(({ name }) => [
  `[INFO] ${name}`, 'Traceback\n'.repeat(25), '[INFO] time: 0.100 sec',
  '[FAILURE] WA', 'output:', 'wrong answer\n'.repeat(25), 'expected:', '3'
].join('\n')).join('\n') + '\n[FAILURE] test failed: 0 AC / 10 cases\n';
const shortLog = cases.map(({ name }) => `[INFO] ${name}\n[SUCCESS] AC\n`).join('') +
  '[SUCCESS] test success: 10 cases\n';
const sampleByName = new Map(cases.map((item) => [item.name, item]));

function updateMessage(rawOutput, status, command = 'updateOutput') {
  const results = context.parseOjOutput(rawOutput, cases);
  const html = context.buildResultsHtml(results, sampleByName, status);
  return { command, output: rawOutput, outputHtml: context.linkifyDiagnostics(rawOutput), resultsHtml: html, html, status, statusText: status };
}

test('mode tabs and action buttons stay in place across modes, statuses, and layouts', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => {
    window.acquireVsCodeApi = () => ({ getState: () => ({}), setState() {}, postMessage() {} });
  });
  for (const width of [1200, 720, 600, 400]) {
    await page.setViewportSize({ width, height: 800 });
    let baseline;
    for (const viewMode of ['tests', 'random', 'run']) {
      await page.goto('about:blank');
      await page.setContent(context.getHtml({
        filePath: fixturePath('main.py'), rootDir: fixturePath(), cases, status: 'idle', viewMode
      }));
      await page.addStyleTag({ content: ':root { --vscode-font-size: 14px; --vscode-font-family: sans-serif; }' });
      const bounds = () => page.evaluate(() => Object.fromEntries(
        ['showTestView', 'showRandomView', 'showRunView', 'run', 'stop', 'layoutToggle', 'refresh'].map((id) => {
          const rect = document.getElementById(id).getBoundingClientRect();
          return [id, [rect.x, rect.y, rect.width, rect.height]];
        })
      ));
      baseline = baseline || await bounds();
      assert.deepEqual(await bounds(), baseline, `${width}px: ${viewMode}`);
      assert.equal(await page.locator('#layoutToggle').isDisabled(), viewMode !== 'tests');
      for (const status of ['running', 'failed', 'passed']) {
        await page.evaluate((data) => window.dispatchEvent(new MessageEvent('message', { data })), updateMessage('', status));
        assert.deepEqual(await bounds(), baseline, `${width}px: ${viewMode}/${status}`);
      }
      if (viewMode === 'tests') {
        await page.locator('#layoutToggle').click();
        assert.deepEqual(await bounds(), baseline, `${width}px: Columns label`);
      }
    }
  }
});

test('Run Output links navigate to source locations in initial and live logs', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => {
    window.sentMessages = [];
    window.acquireVsCodeApi = () => ({ getState: () => ({}), setState() {}, postMessage: (message) => window.sentMessages.push(message) });
  });
  const filePath = fixturePath("contest 日本語's files", "sample_problem", "main.nim");
  const log = `${filePath}(12, 1) Error: <script>bad()</script> & details\n`;
  await page.goto('about:blank');
  await page.setContent(context.getHtml({ filePath, rootDir: fixturePath(), cases: [], status: 'failed', output: log }));
  const clickLink = async (line) => {
    const link = page.locator('#output a');
    assert.equal(await link.count(), 1);
    await link.click();
    assert.deepEqual(await page.evaluate(() => window.sentMessages.at(-1)), { command: 'openLocation', filePath, line: String(line) });
    assert.equal(await page.locator('#output script').count(), 0);
  };
  assert.equal(await page.locator('#output').textContent(), log);
  await clickLink(12);
  const liveLog = log.replace('(12, 1)', '(27, 3)');
  await page.evaluate((data) => window.dispatchEvent(new MessageEvent('message', { data })), updateMessage(liveLog, 'failed'));
  assert.equal(await page.locator('#output').textContent(), liveLog);
  await clickLink(27);
});

for (const [width, stacked] of [[1200, false], [600, false], [1200, true]]) {
  test(`reruns preserve the viewed case and controls (${width}px, stacked=${stacked})`, async (t) => {
    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript((stackedLayout) => {
      let state = { stackedLayout };
      window.sentMessages = [];
      window.acquireVsCodeApi = () => ({
        getState: () => state,
        setState: (value) => { state = value; },
        postMessage: (message) => window.sentMessages.push(message)
      });
    }, stacked);
    await page.goto('about:blank');
    await page.setContent(context.getHtml({
      filePath: fixturePath('main.py'), rootDir: fixturePath(), testDir: fixturePath('test'), cases,
      rawOutput: longLog, output: longLog, status: 'failed'
    }));
    await page.addStyleTag({ content: ':root { --vscode-font-size: 14px; --vscode-editor-font-size: 14px; --vscode-font-family: sans-serif; --vscode-editor-font-family: monospace; }' });
    assert.deepEqual(errors, []);
    assert.equal(await page.locator('[data-result-case]').count(), cases.length);
    await page.locator('[data-result-case="sample-2"] summary').click();
    await page.locator('[data-case-select="sample-3"]').uncheck();
    const viewed = page.locator('[data-result-case="sample-6"]');
    await viewed.evaluate((element) => {
      window.retainedCase = element;
      const top = document.querySelector('header').getBoundingClientRect().bottom;
      window.scrollBy(0, element.getBoundingClientRect().top - top);
    });
    const originalTop = await viewed.evaluate((element) => element.getBoundingClientRect().top);
    assert.ok(await page.evaluate(() => window.scrollY) > 500);

    // Compilation, partial progress, and completion all reuse the same case nodes.
    for (const message of [
      updateMessage('', 'running'),
      updateMessage('[compile] compiling...\n', 'running'),
      updateMessage('[INFO] sample-1\n[SUCCESS] AC\n', 'running', 'updateResults'),
      updateMessage(shortLog, 'passed'),
      updateMessage('', 'running'),
      updateMessage('compile exited with code 1\n', 'failed'),
      updateMessage('', 'running'),
      updateMessage('[INFO] sample-1\n', 'stopped')
    ]) {
      await page.evaluate((data) => window.dispatchEvent(new MessageEvent('message', { data })), message);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const currentTop = await viewed.evaluate((element) => element.getBoundingClientRect().top);
      assert.ok(Math.abs(currentTop - originalTop) <= 1, `view moved from ${originalTop} to ${currentTop} during ${message.status}`);
      assert.equal(await viewed.evaluate((element) => element === window.retainedCase), true);
      assert.equal(await page.locator('[data-result-case="sample-2"]').evaluate((element) => element.open), false);
      assert.equal(await page.locator('[data-case-select="sample-3"]').isChecked(), false);
    }
    assert.equal(await page.locator('[data-result-case="sample-6"] .verdict').textContent(), 'NOT RUN');
    await page.locator('[data-run-case="sample-6"]').click();
    assert.equal(await page.evaluate(() => window.sentMessages.at(-1).command), 'runCase');
    await page.locator('[data-edit-case="sample-6"]').click();
    assert.equal(await page.evaluate(() => window.sentMessages.at(-1).command), 'requestEditCase');
    await page.locator('[data-delete-case="sample-6"]').click();
    assert.equal(await page.evaluate(() => window.sentMessages.at(-1).command), 'requestDeleteCase');
    assert.deepEqual(errors, []);
  });
}
