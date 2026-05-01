# OJ Runner

VS Code extension for projects that use [online-judge-tools](https://github.com/online-judge-tools/oj).

It opens a dedicated `OJ Runner` tab for the currently active source file, shows sample cases from the nearest `test` directory, and runs `oj t -c ...` from that directory's parent.

You can also add new test cases, edit existing `input` / `output` pairs, and delete cases directly from the `Test Cases` section in the panel.

Runs include `--tle 2 --mle 1024 --print-memory` by default. The `--tle` and `--mle` values can be changed from the panel and are remembered per source file. Results show per-case time in integer milliseconds and memory in MB with three decimal places; time values of 1 second or more and memory values of 500 MB or more are highlighted.

For Nim and C++, OJ Runner compiles before running tests and passes the cached executable to `oj t -c`, so compile time is not included in the measured test time. The compiled executable is reused while the source file's timestamp and size are unchanged.

## Usage

1. Install `oj` separately and make sure the `oj` command is available in your shell.
2. Open a folder that contains source files and `test/*.in` / `test/*.out`.
3. Run `OJ Runner: Open Test Panel` from the command palette.
4. Press `Run` in the panel, or run `OJ Runner: Run Tests`.

The extension searches upward from the active file for a `test` directory. This matches the usual layout created by `oj download`, for example:

```text
abc001_a/
  main.cpp
  test/
    sample-1.in
    sample-1.out
```

## Settings

- `ojRunner.testDirectoryName`: defaults to `test`.
- `ojRunner.ojExecutable`: defaults to `oj`.
- `ojRunner.runThroughShell`: defaults to `true` on macOS and Linux runs, making shell `PATH` available to VS Code.
- `ojRunner.shellPath`: shell used for shell execution. Empty means `$SHELL` or `/bin/bash`.
- `ojRunner.shellArgs`: defaults to `["-lc"]` to avoid interactive-shell job control warnings. For `bash` and `zsh`, OJ Runner also sources `~/.bashrc` or `~/.zshrc` before running commands.
- `ojRunner.errorJudgeEnabled`: enables `oj t -e` by default.
- `ojRunner.errorTolerance`: defaults to `1e-6`.
- `ojRunner.ignoreSpacesEnabled`: enables `oj t -S` by default.
- `ojRunner.tleLimit`: defaults to `2`.
- `ojRunner.mleLimit`: defaults to `1024`.
- `ojRunner.commandTemplates`: maps file extensions to commands passed to `oj t -c`.

The panel remembers `Use -e`, the tolerance, `Ignore spaces (-S)`, TLE, MLE, and the previous run result per source file inside the current VS Code workspace.

If the panel shows `oj: command not found`, VS Code could not find `oj` through the configured shell. Keep `ojRunner.runThroughShell` enabled, or set `ojRunner.ojExecutable` to the full path printed by `which oj` in your normal terminal.

Available template variables:

- `${file}`
- `${fileDir}`
- `${fileBasename}`
- `${fileBasenameNoExt}`
- `${workspaceFolder}`

Example:

```json
{
  "ojRunner.commandTemplates": {
    "cpp": "g++ -std=gnu++20 -O2 \"${file}\" -o \"${fileDir}/main\" && \"${fileDir}/main\"",
    "nim": "nim c -r --hints:off -d:debug \"${file}\"",
    "py": "python3 \"${file}\""
  }
}
```

## Development

Open this folder in VS Code and press `F5` to launch an Extension Development Host.
