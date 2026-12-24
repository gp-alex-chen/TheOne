"""Opt-in native Wails/ConPTY lifecycle probe. Run the frontend build first."""

import argparse
import ctypes
import datetime
import json
import os
import re
import subprocess
import tempfile
import time
from ctypes import wintypes
from pathlib import Path

import psutil

ROOT = Path(__file__).resolve().parents[1]
IDS = [f"01900000-0000-7000-8000-{i:012d}" for i in range(1, 5)]


def setup(root):
    project = root / "project"
    home = root / "home"
    local = home / "AppData/Local"
    state = local / "ClaudeSessionManager"
    logs = home / ".claude/projects" / re.sub(r"[^a-zA-Z0-9]", "-", str(project))
    for folder in (project, state, logs, home / "AppData/Roaming", root / "tmp"):
        folder.mkdir(parents=True)

    def write(path, data):
        path.write_text(json.dumps(data, separators=(",", ":")) + "\n", encoding="utf-8")

    for sid in IDS:
        write(logs / (sid + ".jsonl"), {
            "type": "user", "sessionId": sid, "cwd": str(project), "uuid": "synthetic-" + sid,
            "message": {"role": "user", "content": "Synthetic session " + sid},
        })
    write(state / "projects.json", {"dirs": [str(project)]})
    write(state / "open-sessions.json", {"ids": IDS})
    write(state / "settings.json", {"shell": "cmd"})
    write(state / "preferences.json", {
        "session-provider-filter": '["claude"]', "terminal-layout-mode": "grid-2x2",
        "update-last-check-date": str(datetime.date.today()),
    })

    build_env = dict(os.environ, GOOS="windows", GOARCH="amd64", CGO_ENABLED="0",
                     TEMP=str(root / "tmp"), TMP=str(root / "tmp"))
    flags = "-s -w -H windowsgui -X github.com/gp-alex-chen/claude-session-manager/internal/app.Version=dev-soak"
    subprocess.run(["go", "build", "-tags", "webview2 production", "-ldflags", flags,
                    "-o", root / "TheOne.exe", "."], cwd=ROOT, env=build_env, check=True)
    subprocess.run(["go", "build", "-o", root / "claude.exe", "./scripts/testdata/claude.go"],
                   cwd=ROOT, env=build_env, check=True)

    keep = ("SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "PROGRAMFILES", "PROGRAMFILES(X86)",
            "PROGRAMDATA", "ALLUSERSPROFILE", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "SYSTEMDRIVE")
    env = {key: os.environ[key] for key in keep if key in os.environ}
    env.update(PATH=str(root) + ";" + env["SYSTEMROOT"] + "\\System32", HOME=str(home),
               USERPROFILE=str(home), LOCALAPPDATA=str(local), APPDATA=str(home / "AppData/Roaming"),
               TEMP=str(root / "tmp"), TMP=str(root / "tmp"), CLAUDE_CONFIG_DIR=str(home / ".claude"),
               CODEX_HOME=str(home / ".codex"), NO_COLOR="1")
    return env, state / "open-sessions.json"


def app_window(pid, hide=False):
    # Never target a window by caption alone. Only operate on our own host.
    api = ctypes.WinDLL("user32")
    callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    @callback
    def visit(hwnd, _):
        h = wintypes.HWND(hwnd)
        owner = wintypes.DWORD()
        api.GetWindowThreadProcessId(h, ctypes.byref(owner))
        if owner.value == pid:
            name = ctypes.create_unicode_buffer(128)
            api.GetClassNameW(h, name, len(name))
            if name.value == "ClaudeSessionManagerWindow":
                if hide:
                    api.ShowWindow(h, 0)
                else:
                    api.PostMessageW(h, 0x0010, 0, 0)  # WM_CLOSE
                return False
        return True

    api.EnumWindows(visit, 0)


def metrics(processes):
    private = handles = cpu = 0
    for proc in processes:
        try:
            private += proc.memory_info().private
            handles += proc.num_handles()
            times = proc.cpu_times()
            cpu += times.user + times.system
        except psutil.NoSuchProcess:
            continue
    return dict(count=len(processes), privateMiB=round(private / 2**20, 2),
                handles=handles, cpuSeconds=round(cpu, 2))


def run(root, env, snapshot, iteration, seconds):
    startup = subprocess.STARTUPINFO()
    startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    startup.wShowWindow = 0
    app = psutil.Popen([root / "TheOne.exe"], cwd=root, env=env, startupinfo=startup)
    workers = set()

    def sample():
        agents, webviews = [], []
        for proc in app.children(recursive=True):
            workers.add(proc)
            try:
                if proc.name().lower() == "msedgewebview2.exe":
                    webviews.append(proc)
                elif proc.name().lower() == "claude.exe" and "-r" in proc.cmdline():
                    if Path(proc.exe()) != root / "claude.exe":
                        raise RuntimeError("unexpected agent executable")
                    agents.append(proc.cmdline()[-1])
            except psutil.NoSuchProcess:
                continue
        if sorted(agents) == IDS and webviews:
            return dict(host=metrics([app]), web=metrics(webviews), agents=len(agents))

    try:
        deadline = time.monotonic() + 30
        while app.poll() is None and time.monotonic() < deadline:
            if sample():
                break
            time.sleep(0.2)
        else:
            raise RuntimeError("did not restore all four synthetic sessions")
        app_window(app.pid, hide=True)
        start = time.monotonic()
        for elapsed in [*range(0, seconds, 60), seconds]:
            time.sleep(max(0, start + elapsed - time.monotonic()))
            data = sample()
            if not data:
                raise RuntimeError("lost WebView2 or a session during the run")
            print(json.dumps(dict(run=iteration, sec=round(time.monotonic() - start, 2), **data)), flush=True)
        previous = snapshot.stat().st_mtime_ns
        app_window(app.pid)
        if app.wait(timeout=15) != 0:
            raise RuntimeError("nonzero host exit code")
        if snapshot.stat().st_mtime_ns == previous or sorted(json.loads(snapshot.read_text())["ids"]) != IDS:
            raise RuntimeError("shutdown did not persist the four expected IDs")
        _, alive = psutil.wait_procs(list(workers), timeout=7)
        if alive:
            raise RuntimeError(f"{len(alive)} child processes survived shutdown")
    finally:
        # Failure cleanup is limited to processes observed under this launch.
        if app.poll() is None:
            workers.update(app.children(recursive=True))
            app_window(app.pid)
            try:
                app.wait(timeout=7)
            except psutil.TimeoutExpired:
                app.kill()
                app.wait(timeout=7)
        for proc in workers:
            try:
                if proc.is_running():
                    proc.kill()
            except psutil.NoSuchProcess:
                pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seconds", type=int, default=3600, help="first run duration")
    parser.add_argument("--restarts", type=int, default=1, help="additional launches of the same fixture")
    args = parser.parse_args()
    if args.seconds < 1 or args.restarts < 1 or os.name != "nt":
        parser.error("requires Windows and positive seconds/restarts")
    temp = ROOT / ".tmp"
    temp.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=temp, prefix="windows-soak-") as path:
        root = Path(path)
        env, snapshot = setup(root)
        for i in range(args.restarts + 1):
            run(root, env, snapshot, i, args.seconds if i == 0 else 1)
    print(f"PASS: {args.restarts} restarts, all snapshots saved, no surviving children")
