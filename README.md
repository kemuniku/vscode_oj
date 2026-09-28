# OJ Runner

VS Code extension for projects that use [online-judge-tools](https://github.com/online-judge-tools/oj).

It opens a dedicated `OJ Runner` tab for the currently active source file, shows sample cases from the nearest `test` directory, and runs `oj t -c ...` from that directory's parent.

You can also add new test cases, edit existing `input` / `output` pairs, and delete cases directly from the `Test Cases` section in the panel.

Each test case shows Input, Output, Expected, and its verdict together. Rerunning updates these panes in place, preserving the case you are viewing and its expanded/collapsed state. While a new run is pending, the panes retain their previous height to avoid scroll jumps.

Runs include `--tle 2 --mle 1024 --print-memory` by default. The `--tle` and `--mle` values can be changed from the panel and are remembered per source file. Results show per-case time in integer milliseconds and memory in MB with three decimal places; time values of 1 second or more and memory values of 500 MB or more are highlighted.

For Nim and C++, OJ Runner compiles before running tests and passes the cached executable to `oj t -c`, so compile time is not included in the measured test time. The compiled executable is reused while the source file's timestamp, size, and compile command are unchanged. For Nim files, Tests options include a `Use -d:release` checkbox (off by default). Changing this option forces recompilation on the next run, even when a cached executable exists.

## Usage

1. Install `oj` separately and make sure the `oj` command is available in your shell.
2. Open a folder that contains source files and `test/*.in` / `test/*.out`.
3. Run `OJ Runner: Open Test Panel` from the command palette.
4. Press `Run` in the panel, or run `OJ Runner: Run Tests`.

Starting tests brings the OJ Runner tab to the front in its existing editor group, even if another tab is selected. `OJ Runner: Run Random Tests` also brings the panel to the front.

Tests displays up to 4 KiB per input, expected output, actual output, or case diagnostic. Run Output displays up to 32 KiB, keeping the beginning and end. Larger content is marked as truncated to keep mode switching responsive; tests still use the complete files.

The selected `Tests` / `Random` / `Terminal` mode is remembered for each source file in the workspace, including after restarting VS Code. Switching files restores that file's mode; files without a saved selection open in `Tests`.

Starting `oj` sample tests also switches the panel to `Tests`, including when `Random` or `Terminal` is selected, and remembers that selection for the file. Switch modes directly from a source editor or the OJ Runner panel using:

| Mode | Windows / Linux | macOS | Command |
| --- | --- | --- | --- |
| Tests | Ctrl+Alt+Shift+1 | Cmd+Option+Shift+1 | `ojRunner.showTests` |
| Random | Ctrl+Alt+Shift+2 | Cmd+Option+Shift+2 | `ojRunner.showRandom` |
| Terminal | Ctrl+Alt+Shift+3 | Cmd+Option+Shift+3 | `ojRunner.showRun` |
| Toggle Nim release | Ctrl+Alt+Shift+4 | Cmd+Option+Shift+4 | `ojRunner.toggleNimRelease` |

These commands open the panel if needed and select the mode. The Terminal shortcut also focuses the embedded terminal so you can type immediately. The bindings avoid VS Code's standard shortcuts and can be changed in Keyboard Shortcuts by searching for the command names. User bindings or other extensions can assign the same combinations.

The `Terminal` tab contains an embedded terminal that fills the space below the header down to the bottom of the panel. It starts a shell in the source file's directory; type commands directly in the panel. Press the header's `Run` button to save the source, compile it when required, and execute it in that same terminal area. Type or paste standard input directly, use `Ctrl+C` or `Stop` to interrupt, and `Ctrl+D` to end input. Paste using `Ctrl+V`, `Ctrl+Shift+V`, `Shift+Insert`, or `Cmd+V` on macOS. No sample test cases are needed.

You can scroll downward past the output until the last nonempty log line reaches the top of the terminal, even when the output is shorter than the viewport.

Running again replaces the previous process, so a waiting program cannot receive the next run command as input. Sessions are kept per source file while the panel is open. A terminal that stays hidden for 10 minutes is automatically stopped, including its running program; a visible terminal keeps running. Switching files, leaving Terminal mode, or hiding the OJ Runner tab starts the inactivity period. Background output does not extend it. Change `ojRunner.terminalIdleTimeoutMinutes` to adjust the delay, or set it to `0` to disable automatic stopping.

When a terminal stops or the panel closes, recent output is saved in the workspace: up to 32 KiB per file for the 20 most recently used files (at most 640 KiB of output). Returning to a stopped terminal, including after reloading VS Code, shows that history without starting another shell. Press `Run` to execute the file again. Older output and older file histories are discarded. Closing the panel ends all its terminal sessions.

The embedded terminal requires Linux/macOS and Python 3.9+ (`python3` on the extension host's PATH); on Windows, use a WSL workspace. It uses a real PTY and bundled xterm.js assets, with no browser downloads at runtime. Existing sample-case and random-test terminal actions still use VS Code's integrated terminals.

Terminal mode follows VS Code's terminal theme colors, including the ANSI palette, cursor, and selection. Theme changes update the existing terminal without restarting its process or clearing its contents.

For random testing, press `Random` in the panel or run `OJ Runner: Run Random Tests` from the command palette or editor menu. The panel switches to a random testing screen where you can select the actual solution, expected solution, and random input generator. OJ Runner starts a terminal command like:

```sh
oj g/i --hack-actual "python3 main.py" --hack-expected "python3 naive.py" "python3 makerandom.py"
```

Turn off `Use expected output command` in the random testing screen to omit `--hack-expected` and search for inputs that cause the actual solution to fail, such as RE cases.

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
- `ojRunner.cppUseIncludePath`: defaults to `true`; reads C/C++ include paths for C++ compilation.
- `ojRunner.cppConfigurationName`: configuration name in `c_cpp_properties.json`; empty selects the current platform (`Linux`, `Mac`, or `Win32`), then the first configuration. This is independent of the C/C++ status bar selection.
- `ojRunner.cppExtraCompileFlags`: extra arguments appended to the cached C++ `g++` compile command, one compiler argument per item.
- `ojRunner.commandTemplates`: maps file extensions to commands passed to `oj t -c`.

The panel remembers `Use -e`, the tolerance, `Ignore spaces (-S)`, TLE, MLE, and the previous run result per source file inside the current VS Code workspace.

If the panel shows `oj: command not found`, VS Code could not find `oj` through the configured shell. Keep `ojRunner.runThroughShell` enabled, or set `ojRunner.ojExecutable` to the full path printed by `which oj` in your normal terminal.

C++ compilation (`.cpp`, `.cxx`, `.cc`) automatically adds `-I` arguments from the workspace's `.vscode/c_cpp_properties.json` `includePath`, falling back to resource-scoped `C_Cpp.default.includePath` when it is absent. `${default}` inserts the default paths. JSON comments and trailing commas, `${workspaceFolder}`, named workspace folders, `${env:NAME}`, custom `env` variables, `${config:setting}`, and `~` are supported. A trailing `/**` expands to the directory and its subdirectories (directory symlinks are not followed); other wildcard patterns are unsupported. Explicit `cppExtraCompileFlags` are retained. Changes to the resulting compile command invalidate the executable cache. This applies to tests, random tests, and Terminal mode. Includes supplied by `compile_commands.json` or a configuration provider such as CMake Tools are not imported. Invalid configuration or unresolved variables produce an error; set `cppUseIncludePath` to `false` to disable importing paths.

Available template variables:

- `${file}`
- `${fileDir}`
- `${fileBasename}`
- `${fileBasenameNoExt}`
- `${workspaceFolder}`

Example:

```json
{
  "ojRunner.cppExtraCompileFlags": [
    "-std=gnu++20",
    "-I${workspaceFolder}/ac-library"
  ],
  "ojRunner.commandTemplates": {
    "cpp": "g++ -std=gnu++20 -O2 \"${file}\" -o \"${fileDir}/main\" && \"${fileDir}/main\"",
    "nim": "nim cpp -r --hints:off -d:debug \"${file}\"",
    "py": "python3 \"${file}\""
  }
}
```

## Development

Open this folder in VS Code and press `F5` to launch an Extension Development Host.

Run `npm test` for parser, compilation, and run lifecycle regression tests. The full suite runs on Linux/macOS (or WSL) with Node.js 18+, Python 3.9+ (`python3`), Bash (`bash`), and a C++23-capable `g++` on PATH, plus standard POSIX utilities. Tests create isolated temporary files under `os.tmpdir()` and remove them afterward; no personal workspace paths are required. Set `TMPDIR` to use a different temporary directory.

For browser tests, run `npm install`, `npx playwright install chromium --only-shell`, and `npm run test:webview`. The browser terminal integration test uses the same Python/Bash prerequisites.

To package and install the extension into your local VS Code, run:

```sh
./install.sh
```

If the VS Code CLI is not named `code`, run it with `CODE_BIN=/path/to/code ./install.sh`.

### C++ build modes

C++ defaults to `-g -std=c++23 -fsanitize=undefined -ftrapv -Wall -Wextra -DLOCAL_TEST -D_GLIBCXX_DEBUG -I./`.
Enable **Fast mode (C++)** in Tests, or use **OJ Runner: Toggle C++ Fast Mode** (`Ctrl+Alt+Shift+5`, macOS: `Cmd+Alt+Shift+5`), to use `-std=gnu++2b -O2 -DONLINE_JUDGE -DATCODER -Wall -Wextra -mtune=native -march=native -fconstexpr-depth=2147483647 -fconstexpr-loop-limit=2147483647 -fconstexpr-ops-limit=2147483647 -I./`.
The toggle is saved per source file, applies to all execution modes, and invalidates the compilation cache when changed. For random tests, the current panel's mode applies to all C++ participants. Both modes retain extra compile flags and imported C/C++ include paths, and write the executable to the runner's cache with `-o`.
