'use strict';

const maxHistoryBytes = 32 * 1024;
const maxHistoryFiles = 20;

function trimTerminalHistory(value) {
  const data = Buffer.from(String(value || ''), 'utf8');
  if (data.length <= maxHistoryBytes) return data.toString('utf8');
  const prefix = '\x1b[0m[Earlier terminal output omitted]\r\n';
  let start = data.length - maxHistoryBytes + Buffer.byteLength(prefix);
  // Do not split UTF-8 characters or leave the first retained line half cut.
  while (start < data.length && (data[start] & 0xc0) === 0x80) start++;
  const newline = data.indexOf(10, start);
  if (newline >= 0 && newline - start < 1024) start = newline + 1;
  return prefix + data.subarray(start).toString('utf8');
}

class TerminalHistory {
  constructor(memento) {
    this.memento = memento;
    this.entries = new Map();
    const saved = memento && memento.get('ojRunner.terminalHistory', []);
    if (Array.isArray(saved)) {
      for (const entry of saved) {
        if (entry && typeof entry.filePath === 'string' && typeof entry.history === 'string') {
          this.entries.set(entry.filePath, {
            filePath: entry.filePath,
            history: trimTerminalHistory(entry.history),
            lastActivityAt: Number.isFinite(entry.lastActivityAt) ? entry.lastActivityAt : 0
          });
        }
      }
    }
    this.prune();
  }

  prune() {
    this.entries = new Map(Array.from(this.entries.values())
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      .slice(0, maxHistoryFiles)
      .map((entry) => [entry.filePath, entry]));
  }

  get(filePath) {
    return this.entries.get(filePath);
  }

  save(sessions) {
    for (const session of sessions) {
      const suffix = session.running ? '\r\n[Terminal closed. Press Run to start again.]\r\n' : '';
      this.entries.set(session.filePath, {
        filePath: session.filePath,
        history: trimTerminalHistory(session.history + suffix),
        lastActivityAt: session.lastActivityAt
      });
    }
    this.prune();
    return this.memento ? this.memento.update('ojRunner.terminalHistory', Array.from(this.entries.values())) : undefined;
  }
}

module.exports = { TerminalHistory, trimTerminalHistory, maxHistoryBytes, maxHistoryFiles };
