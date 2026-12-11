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


def load_env_file(path):
    env = dict(os.environ)
    p = Path(path).expanduser()
    if not p.is_file():
        return env
    for raw in p.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k, v = k.strip(), v.strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in ("'", '"'):
            v = v[1:-1]
        if k and k not in env:
            env[k] = v
    return env


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--state-dir", default="~/.local/state/intern-radar")
    p.add_argument("--db", default=None)
    p.add_argument("--health", default=None)
    p.add_argument("--env-file", default="~/.config/intern-radar/env")
    p.add_argument("--repo", action="append")
    p.add_argument("--host", default=None)
    p.add_argument("--interval", type=int, default=120)
    a = p.parse_args()
    env = load_env_file(a.env_file)
    min_int = 30 if env.get("ATOMGIT_TOKEN") else 60
    if a.interval < min_int:
        p.error(f"interval must be at least {min_int} seconds")
    os.umask(0o077)
    state = Path(a.state_dir).expanduser().resolve()
    state.mkdir(parents=True, exist_ok=True)
    db_path = str(Path(a.db).expanduser().resolve()) if a.db else str(state / "tasks.sqlite3")
    health_path = str(Path(a.health).expanduser().resolve()) if a.health else str(state / "health.json")
    monitor = Path(__file__).resolve().with_name("monitor.py")
    cmd = [sys.executable, "-u", str(monitor), "--interval", str(a.interval), "--db", db_path, "--health", health_path]
    if a.host:
        cmd.extend(["--host", a.host])
    for r in a.repo or []:
        cmd.extend(["--repo", r])
    stop = False
    child = None
    def shutdown(sig, frame):
        nonlocal stop
        stop = True
        if child is not None and child.poll() is None:
            child.terminate()
    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    pid_file = state / "supervisor.pid"
    with (state / "supervisor.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            p.error("a supervisor already holds this state directory")
        pid_file.write_text(f"{os.getpid()}\n", encoding="utf-8")
        restart_delay = 5
        try:
            while not stop:
                started = time.monotonic()
                child = subprocess.Popen(cmd, env=env)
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
                runtime = time.monotonic() - started
                if runtime >= 60:
                    restart_delay = 5
                delay = restart_delay
                if runtime < 60:
                    restart_delay = min(60, restart_delay * 2)
                print(f"Monitor exited: {child.returncode} Restarting in {delay} seconds.", flush=True)
                child = None
                for _ in range(delay * 2):
                    if stop:
                        break
                    time.sleep(0.5)
        finally:
            try:
                pid_file.unlink(missing_ok=True)
            except OSError:
                pass
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
