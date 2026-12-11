#!/usr/bin/env python3
"""Run one command on a real pseudo-terminal and relay it to a test.

The test talks to this helper on three channels:
  stdin   JSON lines: commands (write, resize, signal, termios, ...)
  stdout  the raw bytes the command wrote to the pty
  stderr  JSON lines: events (ready, exit, termios, ...)

The command is the session leader with the pty as its controlling
terminal, the way a terminal emulator starts a shell. That is what
makes job control, Ctrl-C/Ctrl-Z and SIGWINCH behave as they do for a
person at a real terminal -- none of which a pipe can reproduce.

The parent keeps the slave fd open on purpose: with no slave open the
kernel refuses termios queries on the master once the command has
exited, and a test could no longer ask what state the terminal was
left in. The command leaving is noticed by polling waitpid, and any
output still buffered in the pty is drained before the exit event.
"""
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios

# Command line: pty-run.py COLS ROWS -- cmd arg...
cols = int(sys.argv[1])
rows = int(sys.argv[2])
assert sys.argv[3] == "--"
argv = sys.argv[4:]

master, slave = pty.openpty()


def set_winsize(fd, r, c):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))


set_winsize(slave, rows, cols)

child = os.fork()
if child == 0:
    # Session leader with a controlling terminal (TIOCSCTTY), so the
    # shell inside can do job control and the kernel delivers
    # SIGINT/SIGTSTP/SIGWINCH/SIGHUP the way a terminal does.
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    os.dup2(slave, 0)
    os.dup2(slave, 1)
    os.dup2(slave, 2)
    os.closerange(3, 1024)
    try:
        os.execvp(argv[0], argv)
    except Exception:
        os._exit(127)
    os._exit(127)

# Non-blocking master: reads say EAGAIN when drained instead of hanging.
flags = fcntl.fcntl(master, fcntl.F_GETFL)
fcntl.fcntl(master, fcntl.F_SETFL, flags | os.O_NONBLOCK)
out = sys.stdout.buffer


def event(**kw):
    sys.stderr.write(json.dumps(kw) + "\n")
    sys.stderr.flush()


def on_term(signum, frame):
    try:
        os.kill(child, signal.SIGKILL)
    except OSError:
        pass
    os._exit(128 + signum)


signal.signal(signal.SIGTERM, on_term)
signal.signal(signal.SIGINT, on_term)

event(event="ready", pid=child)

stdin_buf = b""
# Input the terminal has not taken yet. The terminal holds a write when its
# input buffer is full (a long paste, or a program that reads nothing), and how
# much it holds differs by kernel: some drop what does not fit, some wait for
# the program to read. Waiting inside the write would leave this loop reading
# no output and taking no other command until then, which wedges the test, so
# input is offered here instead and written as room appears.
pending = bytearray()
master_open = True
exited = False


def feed():
    """Write as much of the pending input as the terminal takes now."""
    if not master_open:
        pending.clear()
        return
    while pending:
        view = memoryview(pending)
        try:
            n = os.write(master, view)
        except BlockingIOError:
            return
        except OSError:
            # The terminal is gone: nothing will read the rest.
            pending.clear()
            return
        view.release()
        del pending[:n]


def drain():
    """Write everything the pty currently holds to stdout."""
    if not master_open:
        return
    while True:
        try:
            data = os.read(master, 65536)
        except BlockingIOError:
            return
        except OSError:
            return
        if not data:
            return
        out.write(data)
        out.flush()


def do_signal(cmd):
    target = cmd.get("target", "leader")
    sig = getattr(signal, cmd["signal"])
    try:
        if target == "group":
            os.killpg(child, sig)
        elif target == "fg":
            fg = os.tcgetpgrp(master)
            os.killpg(fg, sig)
        else:
            os.kill(child, sig)
    except OSError as e:
        event(event="error", error=str(e))


def handle(line):
    global master_open
    try:
        cmd = json.loads(line)
    except Exception:
        return
    op = cmd.get("cmd")
    try:
        if op == "write":
            data = bytes.fromhex(cmd["hex"]) if "hex" in cmd else cmd.get("text", "").encode()
            if master_open:
                pending.extend(data)
                feed()
        elif op == "resize":
            set_winsize(master, int(cmd["rows"]), int(cmd["cols"]))
        elif op == "signal":
            do_signal(cmd)
        elif op == "hup":
            # The terminal window closing: only the master goes away, and
            # the kernel delivers SIGHUP to the terminal's foreground
            # process group itself -- exactly what a real window close does.
            if master_open:
                os.close(master)
                master_open = False
        elif op == "termios":
            if master_open:
                attrs = termios.tcgetattr(master)
                ws = struct.unpack("HHHH", fcntl.ioctl(master, termios.TIOCGWINSZ, b"\0" * 8))
                cc = [list(c) if isinstance(c, (bytes, bytearray)) else c for c in attrs[6]]
                event(event="termios", iflag=attrs[0], oflag=attrs[1], cflag=attrs[2],
                      lflag=attrs[3], cc=cc, rows=ws[0], cols=ws[1],
                      fg=os.tcgetpgrp(master))
            else:
                event(event="termios", closed=True)
        elif op == "shutdown":
            try:
                os.kill(child, signal.SIGKILL)
            except OSError:
                pass
            event(event="shutdown")
        elif op == "quit":
            os._exit(0)
    except Exception as e:
        event(event="error", error=str(e))


stdin_open = True
while True:
    fds = [0] if stdin_open else []
    if master_open and not exited:
        fds.append(master)
    held = [master] if pending and master_open else []
    try:
        ready, room, _ = select.select(fds, held, [], 0.1)
    except (OSError, select.error):
        ready = []
    for fd in ready:
        if fd == 0:
            try:
                chunk = os.read(0, 65536)
            except OSError:
                chunk = b""
            if not chunk:
                handle(b'{"cmd":"shutdown"}')
                stdin_open = False
                continue
            stdin_buf += chunk
            while b"\n" in stdin_buf:
                line, stdin_buf = stdin_buf.split(b"\n", 1)
                if line.strip():
                    handle(line)
        elif fd == master:
            drain()
    if room:
        feed()
    # Poll the child: it is the only reliable exit signal now that the
    # parent holds a slave fd open (no EOF on the master).
    if not exited:
        try:
            pid, status = os.waitpid(child, os.WNOHANG)
        except ChildProcessError:
            pid, status = child, 0
        if pid:
            # Let any final output land, then drain it before reporting.
            for _ in range(5):
                ready2, _, _ = select.select([master] if master_open else [], [], [], 0.05)
                drain()
                if not ready2:
                    break
            exited = True
            event(event="exit", status=status,
                  code=os.waitstatus_to_exitcode(status))
    if not fds and exited:
        break
