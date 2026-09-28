"""Connect a real Unix PTY to JSON input messages and raw terminal output."""

import errno
import fcntl
import json
import os
import pty
import selectors
import signal
import struct
import sys
import termios
import time


def resize(fd, cols, rows):
    cols = max(2, min(500, int(cols)))
    rows = max(1, min(300, int(rows)))
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def main():
    config = json.loads(sys.argv[1])
    pid, master = pty.fork()
    if pid == 0:
        try:
            os.chdir(config["cwd"])
            resize(0, config.get("cols", 80), config.get("rows", 24))
            os.environ["TERM"] = "xterm-256color"
            os.execvp(config["shell"], [config["shell"]] + config["args"])
        except Exception as error:
            os.write(2, (str(error) + "\r\n").encode())
            os._exit(127)

    stopped = False

    def stop(_signal, _frame):
        nonlocal stopped
        stopped = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGHUP, stop)
    selector = selectors.DefaultSelector()
    selector.register(0, selectors.EVENT_READ)
    selector.register(master, selectors.EVENT_READ)
    os.set_blocking(master, False)
    protocol = bytearray()
    pending = bytearray()
    status = None
    try:
        while not stopped:
            for key, events in selector.select(0.1):
                if key.fd == 0:
                    chunk = os.read(0, 65536)
                    if not chunk:
                        stopped = True
                        break
                    protocol.extend(chunk)
                    while b"\n" in protocol:
                        line, _, remainder = protocol.partition(b"\n")
                        protocol = bytearray(remainder)
                        message = json.loads(line)
                        if message["type"] == "input":
                            pending.extend(message["data"].encode("utf-8"))
                        elif message["type"] == "resize":
                            resize(master, message["cols"], message["rows"])
                        elif message["type"] == "close":
                            stopped = True
                    if pending:
                        selector.modify(master, selectors.EVENT_READ | selectors.EVENT_WRITE)
                else:
                    if events & selectors.EVENT_READ:
                        try:
                            chunk = os.read(master, 65536)
                        except OSError as error:
                            if error.errno != errno.EIO:
                                raise
                            chunk = b""
                        if not chunk:
                            stopped = True
                            break
                        sys.stdout.buffer.write(chunk)
                        sys.stdout.buffer.flush()
                    if events & selectors.EVENT_WRITE and pending:
                        try:
                            count = os.write(master, pending)
                            del pending[:count]
                        except BlockingIOError:
                            pass
                        if not pending:
                            selector.modify(master, selectors.EVENT_READ)
    finally:
        # The foreground job can have a different process group from the shell.
        groups = {pid}
        try:
            groups.add(os.tcgetpgrp(master))
        except OSError:
            pass
        for group in groups:
            if group > 0:
                try:
                    os.killpg(group, signal.SIGHUP)
                except ProcessLookupError:
                    pass
        deadline = time.monotonic() + 0.2
        while time.monotonic() < deadline:
            done, value = os.waitpid(pid, os.WNOHANG)
            if done:
                status = value
                break
            time.sleep(0.01)
        for group in groups:
            if group > 0:
                try:
                    os.killpg(group, signal.SIGKILL)
                except ProcessLookupError:
                    pass
        if status is None:
            _, status = os.waitpid(pid, 0)
        selector.close()
        os.close(master)
    return os.waitstatus_to_exitcode(status)


if __name__ == "__main__":
    sys.exit(main())
