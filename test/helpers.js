'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after } = require('node:test');

// Each test process owns its fixtures, including paths used only by VS Code mocks.
// realpath keeps cwd assertions valid when the OS temporary directory is a symlink.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oj-test-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));

function fixturePath(...parts) {
  return path.join(root, ...parts);
}

module.exports = { fixturePath };
