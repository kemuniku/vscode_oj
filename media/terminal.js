/* global Terminal, FitAddon, vscode */
'use strict';

(() => {
  const view = document.getElementById('runView');
  if (!view || view.hidden) return;
  const mount = document.getElementById('terminalMount');
  const status = document.getElementById('terminalStatus');
  const viewId = Number(view.dataset.terminalViewId);
  let sessionId;
  let running = false;
  let writes = Promise.resolve();
  const styles = getComputedStyle(document.body);
  const terminal = new Terminal({
    cursorBlink: true,
    scrollback: 3000,
    scrollOnUserInput: false,
    fontFamily: styles.getPropertyValue('--vscode-editor-font-family').trim() || 'monospace',
    fontSize: parseInt(styles.getPropertyValue('--vscode-editor-font-size'), 10) || 14,
    theme: readTerminalTheme()
  });
  // VS Code updates theme variables on <html> and theme attributes on <body>.
  const themeObserver = new MutationObserver(() => {
    terminal.options.theme = readTerminalTheme();
  });
  const themeAttributes = { attributes: true, attributeFilter: ['style', 'class', 'data-vscode-theme-id', 'data-vscode-theme-kind'] };
  themeObserver.observe(document.documentElement, themeAttributes);
  themeObserver.observe(document.body, themeAttributes);
  const fit = new FitAddon.FitAddon();
  terminal.loadAddon(fit);
  const surface = document.createElement('div');
  surface.className = 'terminal-surface';
  mount.appendChild(surface);
  terminal.open(surface);
  const scrolling = enableScrollPastOutput(terminal, mount);
  const send = (command, extra = {}) => vscode.postMessage({ command, viewId, sessionId, ...extra });
  const resize = () => {
    if (mount.clientWidth > 0 && mount.clientHeight > 0) {
      fit.fit();
      scrolling.update();
      if (sessionId) send('terminalResize', { cols: terminal.cols, rows: terminal.rows });
    }
  };
  const observer = new ResizeObserver(resize);
  observer.observe(mount);
  terminal.onData((data) => {
    if (running && sessionId) {
      scrolling.revealCursor();
      send('terminalInput', { data });
    }
  });
  terminal.attachCustomKeyEventHandler((event) => {
    const pasteKey = !event.altKey && (
      ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') ||
      (event.shiftKey && !event.ctrlKey && !event.metaKey && event.key === 'Insert')
    );
    if (pasteKey) {
      event.preventDefault();
      event.stopPropagation();
      if (event.type === 'keydown' && !event.repeat && running && sessionId) send('terminalPasteRequest');
      return false;
    }
    // Let VS Code dispatch the mode shortcuts without sending bytes to the PTY.
    if ((event.ctrlKey || event.metaKey) && event.altKey && event.shiftKey && /^Digit[123]$/.test(event.code)) return false;
    // Preserve normal copy when text is selected; otherwise Ctrl+C goes to PTY.
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c' && terminal.hasSelection()) return false;
    return true;
  });
  window.addEventListener('message', (event) => {
    const message = event.data;
    if (!message || message.viewId !== viewId) return;
    if (message.command === 'terminalPaste') {
      if (running && message.sessionId === sessionId && typeof message.data === 'string') {
        terminal.paste(message.data);
        terminal.focus();
      }
      return;
    }
    if (message.command === 'terminalFocus') {
      scrolling.revealCursor();
      terminal.focus();
      return;
    }
    if (message.command === 'terminalUnavailable') {
      running = false;
      status.textContent = message.data;
      scrolling.beforeWrite();
      terminal.writeln(message.data, () => scrolling.afterWrite());
      return;
    }
    if (message.command !== 'terminalReset' && message.command !== 'terminalData') return;
    if (message.command === 'terminalReset') {
      sessionId = message.sessionId;
    } else if (message.sessionId !== sessionId) {
      return;
    }
    running = message.running;
    status.textContent = running ? 'Terminal active' : 'Process finished — use Run to start again';
    // xterm writes asynchronously. Drain older writes before resetting so
    // output from a previous execution cannot appear after the new prompt.
    writes = writes.then(() => new Promise((resolve) => {
      scrolling.beforeWrite(message.command === 'terminalReset');
      if (message.command === 'terminalReset') {
        terminal.reset();
        resize();
      }
      terminal.write(message.data || '', () => {
        scrolling.afterWrite();
        if (message.focus && message.sessionId === sessionId) terminal.focus();
        resolve();
      });
    }));
  });
  window.addEventListener('beforeunload', () => {
    themeObserver.disconnect();
    observer.disconnect();
    scrolling.dispose();
    terminal.dispose();
  });
  resize();
  send('terminalReady', { cols: terminal.cols, rows: terminal.rows });
})();

function readTerminalTheme() {
  const styles = getComputedStyle(document.body);
  const color = (name, fallback) => styles.getPropertyValue(`--vscode-${name}`).trim() || fallback;
  const background = color('terminal-background', color('panel-background', color('editor-background', '#1e1e1e')));
  const foreground = color('terminal-foreground', color('foreground', '#cccccc'));
  const theme = {
    background,
    foreground,
    cursor: color('terminalCursor-foreground', foreground),
    cursorAccent: color('terminalCursor-background', background),
    selectionBackground: color('terminal-selectionBackground', color('editor-selectionBackground')),
    selectionInactiveBackground: color('terminal-inactiveSelectionBackground'),
    selectionForeground: color('terminal-selectionForeground')
  };
  for (const name of ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
    'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite']) {
    theme[name] = color(`terminal-ansi${name[0].toUpperCase()}${name.slice(1)}`);
  }
  return theme;
}

function enableScrollPastOutput(terminal, mount) {
  const rail = document.createElement('div');
  rail.className = 'terminal-scrollbar';
  rail.setAttribute('aria-label', 'Terminal scroll position');
  const extent = document.createElement('div');
  rail.appendChild(extent);
  mount.appendChild(rail);
  let position = 0;
  let maxLine = 0;
  let rowHeight = 1;
  let followOutput = true;
  let applying = false;
  let writing = 0;
  let anchor;

  const normalBuffer = () => terminal.buffer.active.type === 'normal';
  const rememberPosition = () => {
    if (anchor) anchor.dispose();
    anchor = !followOutput && normalBuffer()
      ? terminal.registerMarker(Math.floor(position) - terminal.buffer.active.baseY - terminal.buffer.active.cursorY)
      : undefined;
  };
  const apply = () => {
    const buffer = terminal.buffer.active;
    position = Math.max(0, Math.min(position, maxLine));
    const nativeLine = Math.min(Math.floor(position), buffer.baseY);
    applying = true;
    terminal.scrollToLine(nativeLine);
    // Translate only the visible terminal. No blank lines are written to its
    // buffer, so cursor addressing, input, selection, and PTY rows stay intact.
    terminal.element.style.transform = `translateY(-${(position - nativeLine) * rowHeight}px)`;
    const scrollTop = position * rowHeight;
    if (Math.abs(rail.scrollTop - scrollTop) > 1) rail.scrollTop = scrollTop;
    applying = false;
  };
  const update = () => {
    const screen = terminal.element.querySelector('.xterm-screen');
    rowHeight = (screen && screen.getBoundingClientRect().height / terminal.rows) || rowHeight;
    const buffer = terminal.buffer.active;
    maxLine = 0;
    if (normalBuffer()) {
      for (let line = buffer.length - 1; line >= 0; line--) {
        if (buffer.getLine(line).translateToString(true).length > 0) {
          maxLine = line;
          break;
        }
      }
    }
    rail.style.visibility = normalBuffer() ? '' : 'hidden';
    extent.style.height = `${rail.clientHeight + maxLine * rowHeight}px`;
    if (followOutput) position = buffer.baseY;
    else if (anchor) position = anchor.isDisposed ? 0 : anchor.line + (position % 1);
    apply();
  };
  const onScroll = () => {
    if (applying) return;
    const next = rail.scrollTop >= rail.scrollHeight - rail.clientHeight - 1
      ? maxLine : rail.scrollTop / rowHeight;
    if (Math.abs(next - position) * rowHeight <= 1) return;
    position = next;
    followOutput = Math.abs(position - terminal.buffer.active.baseY) < 0.05;
    apply();
    rememberPosition();
  };
  const onWheel = (event) => {
    if (!normalBuffer() || event.ctrlKey || event.metaKey ||
        (terminal.modes.mouseTrackingMode !== 'none' && !event.shiftKey) || !event.deltaY) return;
    event.preventDefault();
    event.stopPropagation();
    const pixels = event.deltaY * (event.deltaMode === 1 ? rowHeight : event.deltaMode === 2 ? rail.clientHeight : 1);
    rail.scrollTop += pixels;
    onScroll();
  };
  rail.addEventListener('scroll', onScroll);
  mount.addEventListener('wheel', onWheel, { capture: true, passive: false });
  const nativeScroll = terminal.onScroll(() => {
    if (applying || writing) return;
    position = terminal.buffer.active.viewportY;
    followOutput = position === terminal.buffer.active.baseY;
    apply();
    rememberPosition();
  });
  return {
    update,
    beforeWrite(reset = false) {
      writing++;
      if (reset) {
        if (anchor) anchor.dispose();
        anchor = undefined;
        position = 0;
        followOutput = true;
      }
    },
    afterWrite() {
      writing--;
      update();
    },
    revealCursor() {
      const cursor = terminal.buffer.active.baseY + terminal.buffer.active.cursorY;
      if (cursor < position || cursor >= position + terminal.rows) {
        position = Math.max(0, cursor - terminal.rows + 1);
        followOutput = true;
        apply();
        rememberPosition();
      }
    },
    dispose() {
      if (anchor) anchor.dispose();
      nativeScroll.dispose();
      mount.removeEventListener('wheel', onWheel, { capture: true });
      rail.remove();
    }
  };
}
