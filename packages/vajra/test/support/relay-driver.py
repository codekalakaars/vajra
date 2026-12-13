"""Runs Vajra's OpenCode launcher under an interactive shell on a real terminal, with a fake OpenCode.

Usage: relay-driver.py <launcher> <TMPDIR> <PATH with the fake opencode first>
Prints one JSON object saying what happened. A node test cannot make a terminal, so this does.
"""
import json, os, pty, select, signal, sys, time

launcher, tmp, path = sys.argv[1:4]
env = {"HOME": tmp, "TMPDIR": tmp, "PATH": path, "PS1": "VZPROMPT> ", "TERM": "xterm", "LANG": "C.UTF-8"}
pid, fd = pty.fork()
if pid == 0:
    os.execve("/bin/bash", ["bash", "--norc", "--noprofile", "-i"], env)

log = bytearray()


def wait_for(marker, start, seconds=20):
    end = time.monotonic() + seconds
    while marker not in log[start:] and time.monotonic() < end:
        if select.select([fd], [], [], 0.05)[0]:
            try:
                log.extend(os.read(fd, 65536))
            except OSError:
                break
    return marker in log[start:]


def send(data, marker, seconds=20):
    start = len(log)
    os.write(fd, data)
    return wait_for(marker, start, seconds)


result = {}
wait_for(b"VZPROMPT> ", 0)
result["started"] = send((launcher + "\r").encode(), b"FAKE-READY")
result["suspended"] = send(b"\x1a", b"VZPROMPT> ")
result["resumed"] = send(b"fg\r", b"FAKE-RESUMED")
result["typed"] = send(b"x", b"FAKE-DRAFT")



def running_launcher():
    # Only processes whose script is the launcher: this driver names it too, as a later argument.
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        try:
            with open(f"/proc/{name}/cmdline", "rb") as command:
                argv = command.read().split(b"\0")
        except OSError:
            continue
        if len(argv) > 1 and argv[1] == os.fsencode(launcher):
            yield int(name)


# A restart: the relay is the oldest process running the launcher.
start = len(log)
relay = sorted(running_launcher())
if relay:
    os.kill(relay[0], signal.SIGTERM)
result["stopped"] = wait_for(b"VZPROMPT> ", start)

# The markers are built by printf so the echoed command line does not match them.
start = len(log)
os.write(fd, b"printf 'code=%s;\\n' $?\r")
wait_for(b"code=0;", start, 5)
result["code0"] = b"code=0;" in log[start:]
start = len(log)
os.write(fd, b"python3 -c 'import os; print(\"block\" + \"ing\", os.get_blocking(0), os.get_blocking(1))'\r")
result["blocking"] = wait_for(b"blocking True True", start, 10)
try:
    with open(os.path.join(tmp, "vajra-opencode-session-id")) as note:
        result["noted"] = note.read().strip()
except OSError:
    result["noted"] = None

os.kill(pid, signal.SIGKILL)
os.waitpid(pid, 0)
print(json.dumps(result))
