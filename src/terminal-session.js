'use strict';

const cp = require('child_process');
const path = require('path');
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');
const { trimTerminalHistory, maxHistoryBytes } = require('./terminal-history');

class TerminalSession {
  constructor({ filePath, shell, args, cols = 80, rows = 24, onUpdate, idleTimeoutMs = 10 * 60 * 1000, history, historyOnly = false }) {
    this.id = crypto.randomBytes(12).toString('hex');
    this.filePath = filePath;
    this.history = trimTerminalHistory(history);
    this.running = !historyOnly;
    this.disposed = false;
    this.pending = '';
    this.onUpdate = onUpdate;
    this.decoder = new StringDecoder('utf8');
    this.idleTimeoutMs = idleTimeoutMs;
    this.lastActivityAt = Date.now();
    this.active = false;
    if (historyOnly) return;
    this.child = cp.spawn('python3', [
      '-u', path.join(__dirname, 'terminal-bridge.py'),
      JSON.stringify({ cwd: path.dirname(filePath), shell, args, cols, rows })
    ], { cwd: path.dirname(filePath), env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdout.on('data', (chunk) => this.append(this.decoder.write(chunk)));
    this.child.stderr.on('data', (chunk) => this.append(chunk.toString('utf8')));
    this.child.stdin.on('error', () => {}); // A process may exit while input is in flight.
    this.child.on('error', (error) => {
      this.append(`\r\nUnable to start terminal: ${error.message}\r\nPython 3 is required for the embedded terminal.\r\n`);
      this.running = false;
      clearTimeout(this.idleTimer);
      this.flush();
    });
    this.child.on('close', (code) => {
      this.running = false;
      clearTimeout(this.idleTimer);
      this.append(this.decoder.end());
      this.append(this.idleStopped
        ? '\r\n[Terminal stopped after inactivity. Recent output was saved. Press Run to start again.]\r\n'
        : `\r\n[Process exited${code === null ? '' : ` with code ${code}`}]\r\n`);
      this.flush();
    });
    this.touch();
  }

  append(data) {
    if (this.disposed || !data) return;
    this.history = trimTerminalHistory(this.history + data);
    this.pending += data;
    if (Buffer.byteLength(this.pending, 'utf8') > maxHistoryBytes) {
      this.pending = '';
      this.resetPending = true;
    }
    if (!this.timer) this.timer = setTimeout(() => this.flush(), 30);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.disposed) this.onUpdate(this, this.pending, this.resetPending === true);
    this.pending = '';
    this.resetPending = false;
  }

  send(message) {
    if (this.running && !this.stopping && !this.disposed && this.child.stdin.writable) {
      this.child.stdin.write(JSON.stringify(message) + '\n');
    }
  }

  write(data) {
    if (typeof data === 'string' && data.length <= 1024 * 1024) {
      // Hidden webviews can send terminal-protocol replies without user input.
      // Those replies must not extend the period since the terminal was hidden.
      if (this.active) this.touch();
      this.send({ type: 'input', data });
    }
  }

  resize(cols, rows) {
    if (Number.isInteger(cols) && Number.isInteger(rows) && cols > 0 && rows > 0) {
      this.send({ type: 'resize', cols: Math.min(cols, 500), rows: Math.min(rows, 300) });
    }
  }

  touch() {
    this.lastActivityAt = Date.now();
    this.scheduleIdleStop();
  }

  setActive(active) {
    if (this.active === active) return;
    this.active = active;
    this.touch();
  }

  scheduleIdleStop() {
    clearTimeout(this.idleTimer);
    if (!this.running || this.stopping || this.disposed || this.active || this.idleTimeoutMs <= 0) return;
    const remaining = Math.max(0, this.lastActivityAt + this.idleTimeoutMs - Date.now());
    this.idleTimer = setTimeout(() => this.stopForIdle(), remaining);
    this.idleTimer.unref();
  }

  stopForIdle() {
    if (!this.running || this.disposed || this.active || this.stopping) return;
    this.idleStopped = true;
    this.stopProcess();
  }

  stopProcess() {
    if (!this.running || this.stopping) return;
    this.send({ type: 'close' });
    this.stopping = true;
    clearTimeout(this.idleTimer);
    this.child.stdin.end();
    if (this.running) {
      // Also cover a helper blocked by a child that stopped reading its input.
      const timer = setTimeout(() => this.child.kill('SIGTERM'), 1000);
      timer.unref();
      this.child.once('close', () => clearTimeout(timer));
    }
  }

  dispose() {
    if (this.disposed) return;
    this.stopProcess();
    this.disposed = true;
    clearTimeout(this.idleTimer);
    clearTimeout(this.timer);
  }
}

module.exports = { TerminalSession };
