'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const vm = require('node:vm');
const { test } = require('node:test');
const { getCppIncludeFlags } = require('../src/cpp-includes');

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oj includes '日本語 "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'main.cpp');
  fs.mkdirSync(path.join(root, '.vscode'));
  const values = { C_Cpp: {}, ojRunner: {} };
  const vscode = {
    Uri: { file: (fsPath) => ({ fsPath }) },
    workspace: {
      getWorkspaceFolder: () => ({ uri: { fsPath: root } }),
      getConfiguration: (section, uri) => {
        if (section === 'C_Cpp') assert.equal(uri.fsPath, file);
        return { get: (key) => (values[section] || {})[key] };
      }
    }
  };
  const write = (text) => fs.writeFileSync(path.join(root, '.vscode/c_cpp_properties.json'), text);
  return { root, file, values, vscode, write };
}

test('resource defaults, absent configuration, and explicit opt-out', (t) => {
  const s = setup(t);
  assert.deepEqual(getCppIncludeFlags(s.vscode, s.file), []);
  s.values.C_Cpp['default.includePath'] = ['${workspaceFolder}/lib', 'lib'];
  assert.deepEqual(getCppIncludeFlags(s.vscode, s.file), [`-I${s.root}/lib`]);
  s.values.ojRunner.cppUseIncludePath = false;
  assert.deepEqual(getCppIncludeFlags(s.vscode, s.file), []);
});

test('JSONC, configuration selection, default inheritance, arrays and recursive paths', (t) => {
  const s = setup(t);
  fs.mkdirSync(path.join(s.root, 'lib/nested'), { recursive: true });
  fs.symlinkSync(path.join(s.root, 'lib'), path.join(s.root, 'lib/nested/cycle'));
  s.values.C_Cpp['default.includePath'] = ['default'];
  s.values.ojRunner.cppConfigurationName = 'OJ';
  s.write(`{
    // C/C++ permits comments and trailing commas.
    "env": {"LIBS": ["lib/**", "path with spaces"],},
    "configurations": [
      {"name":"other", "includePath": ["wrong"]},
      {"name":"OJ", "includePath": ["\u0024{default}", "\u0024{env:LIBS}", "lib",],},
    ],
  }`);
  assert.deepEqual(getCppIncludeFlags(s.vscode, s.file),
    ['default', 'lib', 'lib/nested', 'path with spaces'].map((p) => `-I${s.root}/${p}`));
  s.write('{"configurations":[{"name":"OJ","includePath":[]}]}');
  assert.deepEqual(getCppIncludeFlags(s.vscode, s.file), []);
  s.write('{"configurations":[{"name":"OJ"}]}');
  assert.deepEqual(getCppIncludeFlags(s.vscode, s.file), [`-I${s.root}/default`]);
});

test('platform configuration and actionable errors', (t) => {
  const s = setup(t);
  const platform = { linux: 'Linux', darwin: 'Mac', win32: 'Win32' }[process.platform];
  s.write(JSON.stringify({ configurations: [
    { name: 'Other', includePath: ['wrong'] }, { name: platform, includePath: ['correct'] }
  ] }));
  assert.deepEqual(getCppIncludeFlags(s.vscode, s.file), [`-I${s.root}/correct`]);
  s.values.ojRunner.cppConfigurationName = 'missing';
  assert.throws(() => getCppIncludeFlags(s.vscode, s.file), /configuration not found/);
  delete s.values.ojRunner.cppConfigurationName;
  s.write('{');
  assert.throws(() => getCppIncludeFlags(s.vscode, s.file), /Unable to read/);
  s.write('{"env":{"LOOP":"${LOOP}"},"configurations":[{"includePath":["${LOOP}"]}]}');
  assert.throws(() => getCppIncludeFlags(s.vscode, s.file), /Circular/);
  s.write('{"configurations":[{"includePath":["${env:OJ_TEST_MISSING_VARIABLE}"]}]}');
  assert.throws(() => getCppIncludeFlags(s.vscode, s.file), /Unknown/);
});

test('imported header compiles with quoted paths and settings changes invalidate cache', (t) => {
  const s = setup(t);
  const filename = path.join(__dirname, '../src/extension.js');
  const context = vm.createContext({
    require: (name) => name === 'vscode' ? s.vscode : require(name.startsWith('.') ? path.resolve(path.dirname(filename), name) : name),
    module: { exports: {} }, Buffer, process
  });
  vm.runInContext(fs.readFileSync(filename, 'utf8'), context);
  context.getCompileCacheDir = () => path.join(s.root, 'build');
  fs.mkdirSync(path.join(s.root, 'include'));
  fs.writeFileSync(path.join(s.root, 'include/answer.h'), '#define ANSWER 42\n');
  fs.writeFileSync(s.file, '#include <answer.h>\nint main() { return ANSWER == 42 ? 0 : 1; }\n');
  s.values.C_Cpp['default.includePath'] = ['${workspaceFolder}/include'];
  const plan = context.buildExecutionPlan(s.file);
  assert.equal(plan.cacheHit, false);
  cp.execSync(plan.compileCommand);
  cp.execSync(plan.runCommand);
  fs.writeFileSync(plan.metaPath, JSON.stringify(plan.signature));
  assert.equal(context.buildExecutionPlan(s.file).cacheHit, true);
  s.values.C_Cpp['default.includePath'].push('another');
  assert.equal(context.buildExecutionPlan(s.file).cacheHit, false);
  context.getOjOptions = () => ({ cppFastEnabled: true });
  const fast = context.buildExecutionPlan(s.file);
  cp.execSync(fast.compileCommand);
  cp.execSync(fast.runCommand);
});

test('terminal, case, and random builds keep cache metadata consistent across mode changes', async (t) => {
  const s = setup(t);
  const filename = path.join(__dirname, '../src/extension.js');
  const context = vm.createContext({
    require: (name) => name === 'vscode' ? s.vscode : require(name.startsWith('.') ? path.resolve(path.dirname(filename), name) : name),
    module: { exports: {} }, Buffer, process,
    target: { filePath: s.file, rootDir: s.root }
  });
  vm.runInContext(fs.readFileSync(filename, 'utf8'), context);
  vm.runInContext('panelState = { target };', context);
  context.getCompileCacheDir = () => path.join(s.root, 'build');
  context.ensureFileSaved = async () => true;
  let fast = false;
  context.getOjOptions = () => ({ cppFastEnabled: fast });
  context.openRunTerminal = (command) => cp.execSync(command, { encoding: 'utf8' });
  fs.writeFileSync(s.file, '#include <cstdio>\nint main() {\n#ifdef ONLINE_JUDGE\nputs("FAST");\n#else\nputs("DEBUG");\n#endif\n}\n');
  const inputPath = path.join(s.root, 'sample.in');
  fs.writeFileSync(inputPath, '');

  const debug = context.buildExecutionPlan(s.file);
  cp.execSync(debug.compileCommand);
  assert.equal(context.buildExecutionPlan(s.file).cacheHit, true);
  for (const mode of ['terminal', 'case', 'random']) {
    fast = true;
    const plan = context.buildExecutionPlan(s.file);
    assert.equal(plan.cacheHit, false);
    if (mode === 'terminal') {
      await context.runFileInTerminal();
    } else if (mode === 'case') {
      cp.execSync(context.buildTerminalCaseCommand(plan, context.target, { inputPath }));
    } else {
      s.values.ojRunner.ojExecutable = 'true';
      cp.execSync(context.buildRandomTestTerminalCommand(plan, undefined, { runCommand: 'true', cacheHit: true }, s.root));
    }
    assert.equal(context.buildExecutionPlan(s.file).cacheHit, true, mode);
    assert.equal(cp.execSync(plan.runCommand, { encoding: 'utf8' }).trim(), 'FAST');
    fast = false;
    const restored = context.buildExecutionPlan(s.file);
    assert.equal(restored.cacheHit, false, mode);
    cp.execSync(restored.compileCommand);
    assert.equal(cp.execSync(restored.runCommand, { encoding: 'utf8' }).trim(), 'DEBUG');
    assert.equal(context.buildExecutionPlan(s.file).cacheHit, true);
  }

  // A failed compiler may have already overwritten its output file.
  const originalCompile = context.getCompileCommand;
  context.getCompileCommand = (_file, _ext, exe) => `(printf broken > ${context.shellQuote(exe)} && false)`;
  const failed = context.buildExecutionPlan(s.file);
  assert.notEqual(cp.spawnSync('sh', ['-c', failed.compileCommand]).status, 0);
  assert.equal(fs.existsSync(failed.metaPath), false);
  context.getCompileCommand = originalCompile;
  assert.equal(context.buildExecutionPlan(s.file).cacheHit, false);
});
