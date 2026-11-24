#!/usr/bin/env python3
"""Deterministic agent-delegate smoke test with synthetic agents and quota."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import uuid

APP = Path(__file__).resolve().with_name("delegate.py")
SELF = Path(__file__).resolve()


def fake_pi():
    session = Path(sys.argv[sys.argv.index("--session") + 1])
    saved = json.loads(session.read_text()) if session.exists() else {"id": str(uuid.uuid4()), "turns": []}
    print(json.dumps({"type": "session", "id": saved["id"]}), flush=True)
    instruction = sys.stdin.read().strip().splitlines()[-1]
    previous = list(saved["turns"])
    saved["turns"].append(instruction)
    session.write_text(json.dumps(saved))

    if instruction in ("spawn-tree", "leave-background-child"):
        child = subprocess.Popen([sys.executable, str(SELF), "fixture-child"], start_new_session=True)
        if instruction == "spawn-tree":
            child.wait()
        else:
            eventually(lambda: Path("allowed/child.json").is_file())
    elif instruction == "write-alpha":
        Path("allowed/result.txt").write_text("alpha")
    elif instruction == "write-beta":
        Path("allowed/result.txt").write_text("beta")
    elif instruction == "continue-alpha":
        assert previous == ["write-alpha"]
        assert Path("allowed/result.txt").read_text() == "alpha"
        Path("allowed/result.txt").write_text("alpha continued")
    else:
        raise AssertionError(f"unexpected synthetic instruction: {instruction}")

    print(json.dumps({"type": "agent_end", "messages": [{"role": "assistant", "stopReason": "stop"}]}), flush=True)


def fake_child():
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    marker = Path("allowed/child.tmp")
    marker.write_text(json.dumps({"pid": os.getpid(), "group": os.getpgrp()}))
    marker.replace("allowed/child.json")
    while True:
        signal.pause()


def fake_quota(usage, reset_seconds):
    for line in sys.stdin:
        request = json.loads(line)
        if request["method"] == "initialize":
            response = {"id": request["id"], "result": {}}
        elif request["method"] == "account/rateLimits/read":
            if usage == "unavailable":
                return
            response = {
                "id": request["id"],
                "result": {
                    "rateLimits": {
                        "limitId": "codex",
                        "primary": {
                            "usedPercent": int(usage),
                            "windowDurationMins": 300,
                            "resetsAt": int(time.time()) + int(reset_seconds),
                        },
                        "secondary": None,
                    },
                },
            }
        else:
            continue
        print(json.dumps(response), flush=True)


def call(argv, *, env=None, ok=True, timeout=25):
    result = subprocess.run(argv, env=env, capture_output=True, text=True, timeout=timeout)
    assert (result.returncode == 0) == ok, (argv, result.returncode, result.stderr, result.stdout)
    return result


def eventually(probe, timeout=12):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = probe()
        if result:
            return result
        time.sleep(0.1)
    raise AssertionError("condition did not become true")


def is_live(pid):
    try:
        stat = Path(f"/proc/{pid}/stat").read_text()
    except FileNotFoundError:
        return False
    return stat.rsplit(") ", 1)[1].split()[0] != "Z"


def smoke(selected_runner):
    with tempfile.TemporaryDirectory(prefix="agent-delegate-smoke-") as temp:
        scratch = Path(temp)
        repo, state, config = scratch / "repo", scratch / "state", scratch / "config.json"
        repo.mkdir()
        (repo / "allowed").mkdir()
        (repo / "allowed" / "seed.txt").write_text("seed")
        (repo / "other").mkdir()
        (repo / "other" / "seed.txt").write_text("seed")
        fake = scratch / "fixture-pi"
        fake.symlink_to(SELF)
        env = dict(os.environ, AGENT_DELEGATE_HOME=str(state), AGENT_DELEGATE_CONFIG=str(config))

        def git(*args, ok=True):
            return call(["git", "-C", str(repo), *args], ok=ok).stdout

        def cli(*args, ok=True):
            return call([sys.executable, str(APP), *args], env=env, ok=ok)

        def set_quota(usage, reset=3600):
            config.write_text(json.dumps({
                "runner": selected_runner,
                "pi": {"command": str(fake)},
                "quota_command": [sys.executable, str(SELF), "fixture-quota", str(usage), str(reset)],
            }))

        def start(name, instruction, *, ok=True):
            return cli("start", name, "--agent", "pi", "--repo", str(repo),
                       "--allow-path", "allowed", "--prompt", instruction, ok=ok)

        git("init", "-q")
        git("add", ".")
        git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture")
        set_quota(20)
        assert json.loads(cli("quota").stdout)["max_parallel"] == 4

        watcher = None
        try:
            blocker = json.loads(start("stop-tree", "spawn-tree").stdout)
            assert blocker["status"] == "queued"
            child_path = Path(blocker["worktree"], "allowed", "child.json")
            child = eventually(lambda: json.loads(child_path.read_text()) if child_path.is_file() else None)
            assert child["pid"] == child["group"] and is_live(child["pid"])
            assert json.loads(cli("status", "stop-tree").stdout)["runs"][0]["status"] == "running"

            set_quota(90)
            assert "already active" in start("blocked-cap", "write-beta", ok=False).stderr
            set_quota(20)
            cursor = str(time.time_ns())
            watcher = subprocess.Popen(
                [sys.executable, str(APP), "watch", "--after", cursor, "--once", "--timeout", "15"],
                env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            )
            alpha = json.loads(start("alpha", "write-alpha").stdout)
            assert alpha["status"] == "queued"
            event = json.loads(cli("wait", "alpha", "--timeout", "15").stdout)
            observed, watcher_error = watcher.communicate(timeout=20)
            assert watcher.returncode == 0, watcher_error
            assert json.loads(observed) == event
            assert event["status"] == "completed" and event["session_id"]
            assert isinstance(event["finished_at"], str) and int(event["finished_at"]) > int(cursor)
            replayed = json.loads(cli("watch", "--after", cursor, "--once", "--timeout", "2").stdout)
            assert replayed == event

            beta = json.loads(start("beta", "write-beta").stdout)
            assert json.loads(cli("wait", "beta", "--timeout", "15").stdout)["status"] == "completed"
            worktrees = {alpha["worktree"], beta["worktree"], blocker["worktree"]}
            assert len(worktrees) == 3 and str(repo) not in worktrees
            assert {alpha["branch"], beta["branch"], blocker["branch"]} == {
                "codex/alpha", "codex/beta", "codex/stop-tree",
            }
            assert Path(alpha["worktree"], "allowed", "result.txt").read_text() == "alpha"
            assert Path(beta["worktree"], "allowed", "result.txt").read_text() == "beta"
            assert git("status", "--porcelain") == ""

            resumed = json.loads(cli("resume", "alpha", "--prompt", "continue-alpha").stdout)
            resumed_event = json.loads(cli("wait", "alpha", "--run", "2", "--timeout", "15").stdout)
            assert resumed["run"] == 2 and resumed["worktree"] == alpha["worktree"]
            assert resumed_event["status"] == "completed" and resumed_event["session_id"] == event["session_id"]
            assert Path(alpha["worktree"], "allowed", "result.txt").read_text() == "alpha continued"
            assert json.loads(cli("verify", "alpha").stdout)["outside_scope"] == []
            Path(alpha["worktree"], "other", "escape.txt").write_text("synthetic unexpected change")
            rejected_scope = json.loads(cli("verify", "alpha", ok=False).stdout)
            assert rejected_scope["outside_scope"] == ["other/escape.txt"]

            stopped = json.loads(cli("stop", "stop-tree").stdout)
            assert stopped["status"] == "stopped"
            eventually(lambda: not is_live(child["pid"]))
            assert json.loads(cli("wait", "stop-tree", "--timeout", "2").stdout)["status"] == "stopped"

            detached = json.loads(start("background-child", "leave-background-child").stdout)
            detached_event = json.loads(cli("wait", "background-child", "--timeout", "4").stdout)
            assert detached_event["status"] == "completed"
            detached_child = json.loads(Path(detached["worktree"], "allowed", "child.json").read_text())
            assert detached_child["pid"] == detached_child["group"]
            eventually(lambda: not is_live(detached_child["pid"]))

            set_quota(72)
            assert json.loads(cli("quota").stdout)["max_parallel"] == 2
            set_quota(72, reset=600)
            assert json.loads(cli("quota").stdout)["max_parallel"] == 3
            set_quota(97)
            assert "97%" in start("blocked-high", "write-beta", ok=False).stderr
            assert "97%" in cli("resume", "alpha", "--prompt", "continue-alpha", ok=False).stderr
            assert len(json.loads(cli("status", "alpha").stdout)["runs"]) == 2
            set_quota("unavailable")
            assert "exited before answering" in start("blocked-unavailable", "write-beta", ok=False).stderr

            for name in ("blocked-cap", "blocked-high", "blocked-unavailable"):
                assert not (state / "tasks" / name).exists()
                assert not (state / "worktrees" / name).exists()
                git("show-ref", "--verify", f"refs/heads/codex/{name}", ok=False)
        finally:
            if watcher is not None and watcher.poll() is None:
                watcher.terminate()
                watcher.communicate(timeout=3)
            for name in ("stop-tree", "alpha", "beta", "background-child"):
                if (state / "tasks" / name / "task.json").is_file():
                    cli("stop", name)

    print(f"PASS ({selected_runner}): background, three isolated worktrees, same-session continuation, scope guard, live + replayed completion, process-tree stop and natural cleanup, quota threshold/cap/reset/unavailable.")


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else None
    if Path(sys.argv[0]).name == "fixture-pi":
        fake_pi()
    elif mode == "fixture-quota":
        fake_quota(*sys.argv[2:])
    elif mode == "fixture-child":
        fake_child()
    else:
        smoke(mode or "auto")
