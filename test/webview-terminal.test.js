'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { fixturePath } = require('./helpers');
const { chromium } = require('playwright');
const { TerminalSession } = require('../src/terminal-session');

test('terminal colors follow VS Code themes without replacing the terminal or losing input', async (t) => {
  const context = vm.createContext({
    require: (name) => name === 'vscode' ? {} : require(name.startsWith('.') ? path.resolve(__dirname, '../src', name) : name),
    module: { exports: {} }, Buffer, process
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/extension.js'), 'utf8'), context);
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.evaluate(() => {
    window.messages = [];
    window.acquireVsCodeApi = () => ({ getState: () => ({}), setState() {}, postMessage: (message) => window.messages.push(message) });
  });
  await page.setContent(context.getHtml({ filePath: fixturePath('main.py'), rootDir: fixturePath(), cases: [], viewMode: 'run', terminalViewId: 1 }));
  await page.addStyleTag({ path: path.join(__dirname, '../media/vendor/xterm.css') });
  await page.addScriptTag({ path: path.join(__dirname, '../media/vendor/xterm.js') });
  await page.addScriptTag({ path: path.join(__dirname, '../media/vendor/addon-fit.js') });
  await page.evaluate(() => {
    const OriginalTerminal = window.Terminal;
    window.Terminal = class extends OriginalTerminal {
      constructor(options) { super(options); window.testTerminal = this; }
    };
  });
  const colorNames = ['Black', 'Red', 'Green', 'Yellow', 'Blue', 'Magenta', 'Cyan', 'White',
    'BrightBlack', 'BrightRed', 'BrightGreen', 'BrightYellow', 'BrightBlue', 'BrightMagenta', 'BrightCyan', 'BrightWhite'];
  for (const [index, background] of ['#182028', '#f0f4f8'].entries()) {
    const colors = Object.fromEntries(colorNames.map((name, i) => [`terminal-ansi${name}`, `#${(0x405060 + i * 0x030201 + index * 0x102030).toString(16)}`]));
    Object.assign(colors, {
      'panel-background': background, 'editor-background': '#010101',
      'terminal-foreground': index ? '#202830' : '#d0d8e0',
      'terminalCursor-foreground': '#aabbcc', 'terminalCursor-background': '#112233',
      'terminal-selectionBackground': '#23456780', 'terminal-inactiveSelectionBackground': '#23456740',
      'terminal-selectionForeground': '#ffffff'
    });
    await page.evaluate((colors) => {
      for (const [key, value] of Object.entries(colors)) document.documentElement.style.setProperty(`--vscode-${key}`, value);
    }, colors);
    if (index === 0) {
      await page.addScriptTag({ path: path.join(__dirname, '../media/terminal.js') });
      const data = colorNames.map((_, i) => `\x1b[${i < 8 ? 30 + i : 90 + i - 8}mCOLOR_${i}\x1b[0m\r\n`).join('') + 'pending input';
      await page.evaluate((data) => window.dispatchEvent(new MessageEvent('message', { data: {
        command: 'terminalReset', viewId: 1, sessionId: 'theme-test', running: true, data, focus: true
      } })), data);
    }
    await page.waitForFunction((background) => window.testTerminal.options.theme.background === background, background);
    await page.waitForFunction(() => document.querySelector('.xterm-rows').textContent.includes('pending input'));
    const theme = await page.evaluate(() => window.testTerminal.options.theme);
    assert.equal(theme.foreground, colors['terminal-foreground']);
    assert.equal(theme.cursor, '#aabbcc');
    assert.equal(theme.cursorAccent, '#112233');
    assert.equal(theme.selectionBackground, '#23456780');
    assert.equal(theme.selectionInactiveBackground, '#23456740');
    assert.equal(theme.selectionForeground, '#ffffff');
    for (const [i, name] of colorNames.entries()) {
      assert.equal(theme[name[0].toLowerCase() + name.slice(1)], colors[`terminal-ansi${name}`]);
      const rgb = colors[`terminal-ansi${name}`].slice(1).match(/../g).map((part) => parseInt(part, 16));
      await page.waitForFunction(({ index, expected }) => {
        const element = document.querySelector(`.xterm-rows .xterm-fg-${index}`);
        return element && getComputedStyle(element).color === expected;
      }, { index: i, expected: `rgb(${rgb.join(', ')})` });
    }
    assert.equal(await page.locator('.terminal-host').evaluate((element) => getComputedStyle(element).backgroundColor), index ? 'rgb(240, 244, 248)' : 'rgb(24, 32, 40)');
    assert.equal(await page.evaluate(() => window.messages.filter((message) => message.command === 'terminalReady').length), 1);
  }
  await page.keyboard.type('x');
  assert.equal(await page.evaluate(() => window.messages.at(-1).data), 'x');
});

test('embedded terminal supports typing, paste, reruns, interruption, resize, and restoration', { timeout: 30000, skip: process.platform === 'win32' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oj-webview-terminal-'));
  const filePath = path.join(root, 'main.py');
  fs.writeFileSync(filePath, 'a = int(input("a: "))\nb = int(input("b: "))\nprint("\\033[32msum:", a+b, "\\033[0m")\n');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const context = vm.createContext({
    require: (name) => name === 'vscode' ? {} : require(name.startsWith('.') ? path.resolve(__dirname, '../src', name) : name),
    module: { exports: {} }, Buffer, process
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/extension.js'), 'utf8'), context);
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
  let session;
  let viewId = 1;
  let clipboardText = '';
  const messages = [];
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(() => { if (session) session.dispose(); });
  const send = (message) => page.evaluate((data) => window.dispatchEvent(new MessageEvent('message', { data })), { viewId, ...message });
  const reset = async () => {
    session.flush();
    await send({ command: 'terminalReset', sessionId: session.id, data: session.history, running: session.running, focus: true });
  };
  const start = async (args) => {
    if (session) session.dispose();
    session = new TerminalSession({
      filePath, shell: 'bash', args,
      onUpdate: (current, data, resetOutput) => {
        if (current !== session) return;
        send({ command: resetOutput ? 'terminalReset' : 'terminalData', sessionId: current.id, data: resetOutput ? current.history : data, running: current.running }).catch(() => {});
      }
    });
    session.setActive(true);
    await reset();
  };
  await page.exposeFunction('postToExtension', async (message) => {
    messages.push(message);
    if (message.command === 'terminalReady') {
      if (!session) await start(['--noprofile', '--norc', '-i']);
      else await reset();
    }
    if (message.command === 'terminalInput' && session && message.sessionId === session.id) session.write(message.data);
    if (message.command === 'terminalPasteRequest') await send({ command: 'terminalPaste', sessionId: message.sessionId, data: clipboardText });
    if (message.command === 'terminalResize' && session) session.resize(message.cols, message.rows);
    if (message.command === 'runFile') await start(['--noprofile', '--norc', '-c', `python3 -u ${context.shellQuote(filePath)}`]);
    if (message.command === 'openRunTerminal') await start(['--noprofile', '--norc', '-i']);
    if (message.command === 'stopTerminal') session.write('\x03');
  });
  await page.addInitScript(() => {
    window.acquireVsCodeApi = () => ({ getState: () => ({}), setState() {}, postMessage: (message) => window.postToExtension(message) });
  });
  await page.route('http://oj.test/**', async (route) => {
    const requested = new URL(route.request().url()).pathname;
    if (requested === '/') {
      const html = context.getHtml({
        filePath, rootDir: root, cases: [], status: 'idle', viewMode: 'run', terminalViewId: viewId,
        terminalAssets: { style: '/vendor/xterm.css', script: '/vendor/xterm.js', fit: '/vendor/addon-fit.js', client: '/terminal.js' }
      });
      await route.fulfill({ contentType: 'text/html', body: html.replace('</head>', '<style>:root { --vscode-font-size: 14px; --vscode-font-family: sans-serif; --vscode-editor-font-family: monospace; --vscode-editor-background: #1e1e1e; --vscode-foreground: #ccc; --vscode-button-background: #007acc; --vscode-button-foreground: white; --vscode-panel-border: #555; }</style></head>') });
    } else {
      await route.fulfill({ path: path.join(__dirname, '../media', requested), contentType: requested.endsWith('.css') ? 'text/css' : 'text/javascript' });
    }
  });
  const outputContains = (text) => page.waitForFunction((value) => document.querySelector('.xterm-rows').textContent.includes(value), text);
  const checkTerminalBounds = async () => {
    const bounds = await page.evaluate(() => {
      const terminal = document.getElementById('terminalMount').getBoundingClientRect();
      return {
        top: terminal.top, bottom: terminal.bottom,
        headerBottom: document.querySelector('header').getBoundingClientRect().bottom,
        viewportHeight: window.innerHeight, documentHeight: document.documentElement.scrollHeight
      };
    });
    assert.equal(bounds.top, bounds.headerBottom);
    assert.equal(bounds.bottom, bounds.viewportHeight);
    assert.equal(bounds.documentHeight, bounds.viewportHeight);
    assert.equal(await page.locator('#runView button, #runView .command').count(), 0);
  };
  await page.goto('http://oj.test/');
  await page.waitForFunction(() => document.getElementById('terminalStatus').textContent.includes('active'));
  await checkTerminalBounds();
  await page.locator('#run').focus();
  await send({ command: 'terminalFocus', viewId: viewId - 1 });
  assert.equal(await page.locator('#run').evaluate((element) => element === document.activeElement), true);
  await send({ command: 'terminalFocus' });
  assert.equal(await page.locator('.xterm-helper-textarea').evaluate((element) => element === document.activeElement), true);
  await page.evaluate(() => {
    window.shortcutEvents = [];
    window.addEventListener('keydown', (event) => {
      if (event.ctrlKey && event.altKey && event.shiftKey && /^Digit[123]$/.test(event.code)) {
        window.shortcutEvents.push({ code: event.code, prevented: event.defaultPrevented });
      }
    });
  });
  const inputCount = messages.filter((message) => message.command === 'terminalInput').length;
  for (const digit of ['1', '2', '3']) await page.keyboard.press(`Control+Alt+Shift+Digit${digit}`);
  assert.equal(messages.filter((message) => message.command === 'terminalInput').length, inputCount);
  assert.deepEqual(await page.evaluate(() => window.shortcutEvents), [
    { code: 'Digit1', prevented: false }, { code: 'Digit2', prevented: false }, { code: 'Digit3', prevented: false }
  ]);
  await page.keyboard.type('printf "SHELL_OK\\n"');
  await page.keyboard.press('Enter');
  await outputContains('SHELL_OK');
  for (const shortcut of ['Control+v', 'Control+Shift+v', 'Meta+v', 'Shift+Insert']) {
    const before = messages.filter((message) => message.command === 'terminalPasteRequest').length;
    const marker = `PASTE_日本語_${before}`;
    clipboardText = `printf "${marker}\\n"`;
    await page.keyboard.press(shortcut);
    await outputContains(marker);
    assert.equal(messages.filter((message) => message.command === 'terminalPasteRequest').length, before + 1);
    await page.keyboard.press('Enter');
    await outputContains(marker);
  }
  // Hidden inactivity stops the process but leaves a replayable terminal view.
  session.idleTimeoutMs = 60;
  session.setActive(false);
  await page.waitForFunction(() => document.getElementById('terminalStatus').textContent.includes('finished'));
  await outputContains('Terminal stopped after inactivity');
  const stoppedSession = session;
  viewId++;
  await page.reload();
  await outputContains('SHELL_OK');
  await outputContains('Terminal stopped after inactivity');
  assert.equal(session, stoppedSession);
  assert.equal(session.running, false);
  const stoppedInputCount = messages.filter((message) => message.command === 'terminalInput').length;
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('x');
  assert.equal(messages.filter((message) => message.command === 'terminalInput').length, stoppedInputCount);
  await page.locator('#run').click();
  await outputContains('a: ');
  await page.keyboard.type('20');
  await page.keyboard.press('Enter');
  await outputContains('b: ');
  clipboardText = '22\n';
  await page.keyboard.press('Control+Shift+v');
  await outputContains('sum: 42');
  await page.locator('#run').click();
  await outputContains('a: ');
  await page.evaluate(() => {
    const transfer = new DataTransfer();
    transfer.setData('text/plain', '20\n22\n');
    document.querySelector('.xterm-helper-textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  });
  await outputContains('sum: 42');
  await page.waitForFunction(() => document.getElementById('terminalStatus').textContent.includes('finished'));
  const oldCols = messages.filter((message) => message.command === 'terminalResize').at(-1).cols;
  await page.setViewportSize({ width: 600, height: 800 });
  await page.waitForTimeout(100);
  assert.ok(messages.filter((message) => message.command === 'terminalResize').at(-1).cols < oldCols);
  await checkTerminalBounds();
  const oldRows = messages.filter((message) => message.command === 'terminalResize').at(-1).rows;
  await page.setViewportSize({ width: 600, height: 1400 });
  await page.waitForTimeout(100);
  await checkTerminalBounds();
  assert.ok(messages.filter((message) => message.command === 'terminalResize').at(-1).rows > oldRows);
  viewId++;
  await page.reload();
  await outputContains('sum: 42');
  await page.locator('#run').click();
  await outputContains('a: ');
  await page.keyboard.press('Control+c');
  await page.waitForFunction(() => document.getElementById('terminalStatus').textContent.includes('finished'));
  await page.locator('#run').click();
  await outputContains('a: ');
  await page.locator('#stop').click();
  await page.waitForFunction(() => document.getElementById('terminalStatus').textContent.includes('finished'));
  // Queue output and immediately replace the screen, as a fast rerun can do.
  await page.evaluate(({ viewId, sessionId }) => {
    for (const data of [
      { command: 'terminalData', data: 'OLD_OUTPUT\r\n'.repeat(2000) },
      { command: 'terminalReset', data: 'FRESH_SCREEN\r\n' },
      { command: 'terminalData', data: 'LATEST_OUTPUT\r\n' }
    ]) window.dispatchEvent(new MessageEvent('message', { data: { ...data, viewId, sessionId, running: true } }));
  }, { viewId, sessionId: session.id });
  await outputContains('LATEST_OUTPUT');
  assert.ok(!(await page.locator('.xterm-rows').textContent()).includes('OLD_OUTPUT'));
  const replaceOutput = async (data) => {
    await send({ command: 'terminalReset', sessionId: session.id, data, running: false });
    await page.waitForTimeout(50);
  };
  const lastLineAtTop = async (text) => {
    await page.waitForFunction((value) => {
      const line = Array.from(document.querySelectorAll('.xterm-rows > div')).find((row) => row.textContent === value);
      return line && Math.abs(line.getBoundingClientRect().top - document.querySelector('.terminal-surface').getBoundingClientRect().top) <= 1;
    }, text);
  };
  const scrollDown = async () => {
    await page.locator('#terminalMount').hover();
    await page.mouse.wheel(0, 100000);
  };
  await replaceOutput('');
  assert.equal(await page.locator('.terminal-scrollbar').evaluate((rail) => rail.scrollHeight - rail.clientHeight), 0);
  await replaceOutput('FIRST\r\nMIDDLE\r\nLAST\r\n');
  await outputContains('LAST');
  const sizesBeforeScroll = messages.filter((message) => message.command === 'terminalResize').length;
  await scrollDown();
  await lastLineAtTop('LAST');
  const bottom = await page.locator('.terminal-scrollbar').evaluate((rail) => rail.scrollTop);
  await scrollDown();
  await page.waitForTimeout(50);
  assert.equal(await page.locator('.terminal-scrollbar').evaluate((rail) => rail.scrollTop), bottom);
  assert.equal(messages.filter((message) => message.command === 'terminalResize').length, sizesBeforeScroll);
  await send({ command: 'terminalData', sessionId: session.id, data: 'NEW_LAST\r\n', running: false });
  await page.waitForTimeout(50);
  await lastLineAtTop('LAST'); // Additional output does not move the viewed line.
  await scrollDown();
  await lastLineAtTop('NEW_LAST');
  await page.setViewportSize({ width: 600, height: 800 });
  await page.waitForTimeout(100);
  await lastLineAtTop('NEW_LAST');
  await replaceOutput(Array.from({ length: 200 }, (_, index) => `ROW_${index}`).join('\r\n') + '\r\n');
  await scrollDown();
  await lastLineAtTop('ROW_199');
  await page.mouse.wheel(0, -100000);
  await lastLineAtTop('ROW_0');
  await replaceOutput('NORMAL\r\n\x1b[?1049hALTERNATE');
  await outputContains('ALTERNATE');
  assert.equal(await page.locator('.terminal-scrollbar').isVisible(), false);
  await replaceOutput('FIRST\r\nMIDDLE\r\nLAST\r\n');
  await scrollDown();
  await lastLineAtTop('LAST');
  assert.deepEqual(errors, []);
});
