'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// Preserve quoted strings while removing JSONC comments and trailing commas.
function parseJsonc(text) {
  const strings = /"(?:\\.|[^"\\])*"/g;
  const withoutComments = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (token) => token.startsWith('"') ? token : token.replace(/[^\r\n]/g, ' '));
  return JSON.parse(withoutComments.replace(new RegExp(`${strings.source}|,\\s*(?=[}\\]])`, 'g'),
    (token) => token.startsWith('"') ? token : ''));
}

function getCppIncludeFlags(vscode, filePath) {
  const uri = vscode.Uri.file(filePath);
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  const root = folder ? folder.uri.fsPath : path.dirname(filePath);
  const settings = vscode.workspace.getConfiguration('C_Cpp', uri);
  const runner = vscode.workspace.getConfiguration('ojRunner', uri);
  if (runner.get('cppUseIncludePath') === false) return [];
  const defaults = settings.get('default.includePath') || [];
  let properties = {};
  const propertiesPath = path.join(root, '.vscode', 'c_cpp_properties.json');
  if (folder && fs.existsSync(propertiesPath)) {
    try {
      properties = parseJsonc(fs.readFileSync(propertiesPath, 'utf8'));
      if (!properties || typeof properties !== 'object') throw new Error('Expected an object');
    } catch (error) {
      throw new Error(`Unable to read ${propertiesPath}: ${error.message}`);
    }
  }
  const configurations = Array.isArray(properties.configurations) ? properties.configurations.filter(Boolean) : [];
  const name = runner.get('cppConfigurationName');
  const platformName = { linux: 'Linux', darwin: 'Mac', win32: 'Win32' }[process.platform];
  const configuration = name
    ? configurations.find((item) => item.name === name)
    : configurations.find((item) => item.name === platformName) || configurations[0];
  if (name && !configuration) throw new Error(`C/C++ configuration not found: ${name}`);
  const includes = configuration && configuration.includePath !== undefined ? configuration.includePath : defaults;
  const env = properties.env || {};
  const variables = {
    workspaceFolder: root, workspaceRoot: root, workspaceFolderBasename: path.basename(root),
    file: filePath, fileDirname: path.dirname(filePath), fileBasename: path.basename(filePath),
    fileBasenameNoExtension: path.basename(filePath, path.extname(filePath)), userHome: os.homedir()
  };
  function expand(value, stack = []) {
    if (Array.isArray(value)) return value.flatMap((item) => expand(item, stack));
    if (typeof value !== 'string' || !value) return [];
    const match = /\$\{([^}]+)\}/.exec(value);
    if (!match) return [value];
    const key = match[1];
    if (stack.includes(key)) throw new Error(`Circular C/C++ includePath variable: ${key}`);
    let replacement;
    if (key === 'default') replacement = defaults;
    else if (Object.hasOwn(variables, key)) replacement = variables[key];
    else if (key.startsWith('workspaceFolder:')) {
      const named = (vscode.workspace.workspaceFolders || []).find((item) => item.name === key.slice(16));
      replacement = named && named.uri.fsPath;
    } else if (key.startsWith('config:')) {
      replacement = vscode.workspace.getConfiguration(undefined, uri).get(key.slice(7));
    } else {
      const envKey = key.replace(/^env[:.]/, '');
      replacement = Object.hasOwn(env, envKey) ? env[envKey] : process.env[envKey];
    }
    if (replacement === undefined) throw new Error(`Unknown C/C++ includePath variable: ${key}`);
    return expand(replacement, stack.concat(key)).flatMap((item) =>
      expand(value.slice(0, match.index) + item + value.slice(match.index + match[0].length), stack));
  }
  const directories = new Set();
  function addRecursive(directory) {
    directories.add(directory);
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
    catch (error) {
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return;
      throw error;
    }
    // Do not follow directory symlinks: recursive workspace includes can contain cycles.
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) addRecursive(path.join(directory, entry.name));
    }
  }
  for (let include of expand(includes)) {
    include = include.replace(/^~(?=$|[\\/])/, os.homedir());
    const recursive = /[\\/]\*\*$/.test(include);
    if (recursive) include = include.slice(0, -2);
    if (include.includes('*')) throw new Error(`Unsupported C/C++ includePath wildcard: ${include}`);
    const directory = path.resolve(root, include);
    if (recursive) addRecursive(directory);
    else directories.add(directory);
  }
  return Array.from(directories, (directory) => `-I${directory}`);
}

module.exports = { getCppIncludeFlags };
