#!/usr/bin/env python3
"""Linux fallback supervisor for hosts without systemd."""
import argparse
import fcntl
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--state-dir", default="~/.local/state/intern-radar")
    p.add_argument("--interval", type=int, default=120)
    a = p.parse_args()
    if a.interval < 60:
        p.error("interval must be at least 60 seconds")
    os.umask(0o077)
    state = Path(a.state_dir).expanduser().resolve()
    state.mkdir(parents=True, exist_ok=True)
    monitor = Path(__file__).resolve().with_name("monitor.py")
    stop = False
    child = None
    def shutdown(sig, frame):
        nonlocal stop
        stop = True
        if child is not None and child.poll() is None:
            child.terminate()
    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    with (state / "supervisor.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            p.error("a supervisor already holds this state directory")
        while not stop:
            child = subprocess.Popen([sys.executable, "-u", str(monitor),
                "--interval", str(a.interval), "--db", str(state / "tasks.sqlite3"),
                "--health", str(state / "health.json")])
            while child.poll() is None and not stop:
                time.sleep(0.5)
            if stop and child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
            if stop:
                break
            print("Monitor exited:", child.returncode, "Restarting in 5 seconds.", flush=True)
            child = None
            for _ in range(10):
                if stop:
                    break
                time.sleep(0.5)
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
