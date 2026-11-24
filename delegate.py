#!/usr/bin/env python3
"""Dispatch named agent sessions from an independent WSL worktree."""
import argparse
from contextlib import contextmanager
import fcntl
import json
import math
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import signal
import subprocess
import sys
import time
import uuid

from adapters import agent_command, build, failure_from_event, session_from_event
import quota
import runner

APP = Path(__file__).resolve()
ROOT = Path(os.environ.get("AGENT_DELEGATE_HOME", Path.home() / ".local/state/agent-delegate")).expanduser().resolve()
CONFIG = Path(os.environ.get("AGENT_DELEGATE_CONFIG", Path.home() / ".config/agent-delegate/config.json")).expanduser().resolve()
TERMINAL = {"completed", "failed", "stopped"}
NAME_PATTERN = re.compile(r"[a-z0-9][a-z0-9_-]{0,62}\Z")


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def save(path, value):
    temporary = path.with_suffix(".tmp")
    with temporary.open("w", encoding="utf-8") as file:
        json.dump(value, file, ensure_ascii=False, indent=2)
        file.write("\n")
        file.flush()
        os.fsync(file.fileno())
    temporary.replace(path)


@contextmanager
def locked():
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (ROOT / ".lock").open("a") as file:
        fcntl.flock(file, fcntl.LOCK_EX)
        yield


def task_path(name):
    if not NAME_PATTERN.fullmatch(name):
        raise RuntimeError("Task name must contain 1–63 lowercase letters, digits, dashes or underscores.")
    return ROOT / "tasks" / name / "task.json"


def task(name):
    path = task_path(name)
    if not path.is_file():
        raise RuntimeError(f"Unknown task: {name}")
    return load(path)


def tasks():
    return [load(path) for path in sorted((ROOT / "tasks").glob("*/task.json"))]


def command(argv, **kwargs):
    result = subprocess.run(argv, capture_output=True, text=True, **kwargs)
    if result.returncode:
        detail = result.stderr.strip() or result.stdout.strip() or f"exit {result.returncode}"
        raise RuntimeError(f"{argv[0]}: {detail}")
    return result.stdout.strip()


def git(path, *args):
    return command(["git", "-C", str(path), *args])


def output(value):
    print(json.dumps(value, ensure_ascii=False), flush=True)


def config():
    settings = load(CONFIG) if CONFIG.exists() else {}
    if not isinstance(settings, dict):
        raise RuntimeError("Configuration must be a JSON object.")
    for agent in ("codex", "pi", "deepseek"):
        if agent in settings and not isinstance(settings[agent], dict):
            raise RuntimeError(f"{agent} configuration must be an object.")
    return settings


def finish(run, status, returncode):
    if run["status"] in TERMINAL:
        return
    run.update(status=status, returncode=returncode, finished_at=time.time_ns())


def reconcile(record):
    run = record["runs"][-1]
    if run["status"] in TERMINAL or time.time_ns() - run["started_at"] < 3_000_000_000:
        return
    if run.get("runner", "systemd") == "process":
        inactive = "pid" not in run or not runner.process_active(run)
    else:
        state = subprocess.run(
            ["systemctl", "--user", "show", "--property=ActiveState", "--value", run["unit"]],
            capture_output=True, text=True, timeout=5,
        )
        inactive = state.stdout.strip() in {"inactive", "failed"}
    if inactive:
        finish(run, "stopped" if run.get("stop_requested") else "failed", None)
        save(task_path(record["name"]), record)


def gate(settings):
    records = tasks()
    for record in records:
        reconcile(record)
    active = sum(record["runs"][-1]["status"] not in TERMINAL for record in records)
    if quota.enabled(settings):
        return quota.check(settings, active)
    maximum = settings.get("max_parallel", 4)
    if type(maximum) is not int or maximum < 1:
        raise RuntimeError("max_parallel must be a positive integer.")
    if active >= maximum:
        raise RuntimeError(f"Maximum of {maximum} concurrent jobs reached; {active} already active.")


def allowed_paths(values):
    result = []
    for value in values:
        path = PurePosixPath(value)
        if (path.is_absolute() or ".." in path.parts or not path.parts or ".git" in path.parts
                or any(ord(char) < 32 for char in value)):
            raise RuntimeError(f"Use a repository-relative file or directory: {value}")
        result.append(str(path))
    return sorted(set(result))


def prompt_text(args, record):
    message = Path(args.prompt_file).read_text(encoding="utf-8") if args.prompt_file else args.prompt
    if not message.strip():
        raise RuntimeError("Prompt must contain text.")
    if record["read_only"]:
        scope = "This is a read-only task. Do not change files, commits, or Git metadata."
    else:
        paths = "\n".join(f"- {path}" for path in record["allowed_paths"])
        scope = f"Only edit files within these repository-relative paths:\n{paths}"
    return f"{scope}\nLeave commits, pushes and pull requests to the coordinator.\n\n{message}\n"


def get_worktree(args, name):
    repo = Path(git(Path(args.repo).resolve(), "rev-parse", "--show-toplevel"))
    if args.worktree:
        target = Path(args.worktree).resolve()
        if target == repo.resolve() or Path(git(target, "rev-parse", "--show-toplevel")).resolve() != target:
            raise RuntimeError("--worktree must be a separate checkout root.")
        if git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir") != git(
            target, "rev-parse", "--path-format=absolute", "--git-common-dir"
        ):
            raise RuntimeError("The supplied worktree is from a different repository.")
        if any(record["worktree"] == str(target) for record in tasks()):
            raise RuntimeError("The supplied worktree already belongs to a named task.")
        return repo, target, git(target, "symbolic-ref", "--short", "HEAD"), git(target, "rev-parse", "HEAD")
    branch = f"codex/{name}"
    base = git(repo, "rev-parse", "--verify", "--end-of-options", f"{args.base}^{{commit}}")
    target = ROOT / "worktrees" / name
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    git(repo, "worktree", "add", "-b", branch, str(target), base)
    return repo, target, branch, base


def validate_prompt(args):
    if not (args.prompt or args.prompt_file):
        raise RuntimeError("Provide --prompt or --prompt-file.")
    if args.prompt_file:
        args.prompt_file = str(Path(args.prompt_file).resolve(strict=True))
    if args.command == "start":
        if args.read_only and args.allow_path:
            raise RuntimeError("Use either --read-only or --allow-path.")
        if not args.read_only and not args.allow_path:
            raise RuntimeError("Write tasks require at least one --allow-path.")


def dispatch(args):
    validate_prompt(args)
    path = task_path(args.name)
    with locked():
        settings = config()
        if args.command == "start":
            if path.exists():
                raise RuntimeError(f"Task already exists: {args.name}. Use resume or a new task name.")
            paths = allowed_paths(args.allow_path)
            record = dict(name=args.name, agent=args.agent, read_only=args.read_only, allowed_paths=paths,
                          session_id=None, session_file=str(path.parent / "session.jsonl"), runs=[])
        else:
            record = task(args.name)
            reconcile(record)
            if record["runs"][-1]["status"] not in TERMINAL:
                raise RuntimeError(f"Task is already active: {args.name}")
            if args.command == "resume":
                if not record["session_id"]:
                    raise RuntimeError(f"{args.name} has no saved session. Use retry after inspecting its log.")
                if record["agent"] != "codex" and not Path(record["session_file"]).is_file():
                    raise RuntimeError(f"Saved session file is missing for {args.name}.")
            elif record["session_id"] or record["runs"][-1]["status"] == "completed":
                raise RuntimeError(f"{args.name} already has a session. Use resume.")
        prompt = prompt_text(args, record)
        adapter = build(record["agent"], record["session_id"], record["session_file"], settings,
                        read_only=record["read_only"])
        executable = adapter[0]
        if executable == "/usr/bin/env":
            executable = next(arg for arg in adapter[1:] if "=" not in arg)
        if not shutil.which(executable):
            raise RuntimeError(f"Agent executable is unavailable: {executable}. Run doctor.")
        selected_runner = runner.backend(settings)
        env_keys = runner.environment_keys(settings)
        env_file = None
        if settings.get("environment_file"):
            env_file = Path(settings["environment_file"]).expanduser().resolve(strict=True)
            if not env_file.is_file() or env_file.stat().st_mode & 0o077:
                raise RuntimeError("environment_file must be a private regular file (chmod 600).")
        gate(settings)
        env = {key: os.environ[key] for key in env_keys}
        env.update(HOME=str(Path.home()), PATH=os.environ["PATH"],
                   AGENT_DELEGATE_HOME=str(ROOT), AGENT_DELEGATE_CONFIG=str(CONFIG))
        if env_file and selected_runner == "process":
            env = {**env, **runner.read_environment(env_file),
                   **{key: env[key] for key in ("HOME", "PATH", "AGENT_DELEGATE_HOME", "AGENT_DELEGATE_CONFIG")}}
        if args.command == "start":
            repo, worktree, branch, base = get_worktree(args, args.name)
            record.update(repo=str(repo), worktree=str(worktree), branch=branch, base=base)
        number = len(record["runs"]) + 1
        run_dir = path.parent / f"run-{number}"
        run_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        (run_dir / "prompt.txt").write_text(prompt, encoding="utf-8")
        run = dict(number=number, runner=selected_runner, unit=f"agent-delegate-{uuid.uuid4().hex}.service",
                   status="starting", started_at=time.time_ns(), log=str(run_dir / "agent.jsonl"))
        record["runs"].append(run)
        save(path, record)
        argv = [sys.executable, str(APP), "_run", args.name, str(number)]
        try:
            if selected_runner == "systemd":
                service = [
                    "systemd-run", "--user", "--quiet", "--collect", "--service-type=exec",
                    "--property=KillMode=control-group", "--property=TimeoutStopSec=5s",
                    f"--unit={run['unit']}", f"--working-directory={record['worktree']}",
                    *(f"--setenv={key}={env[key]}" for key in
                      ("PATH", "AGENT_DELEGATE_HOME", "AGENT_DELEGATE_CONFIG")),
                    *(f"--setenv={key}" for key in env_keys),
                ]
                if env_file:
                    service.append(f"--property=EnvironmentFile={env_file}")
                command([*service, *argv], timeout=15)
            else:
                with (run_dir / "runner.log").open("ab") as logfile:
                    process = subprocess.Popen(
                        argv, cwd=record["worktree"], env=env, start_new_session=True,
                        stdin=subprocess.DEVNULL, stdout=logfile, stderr=logfile,
                    )
                run.update(pid=process.pid, boot_id=runner.boot_id(), process_start=runner.process_start(process.pid))
                if run["process_start"] is None:
                    raise RuntimeError("The background supervisor exited at launch. See runner.log.")
                save(path, record)
        except (OSError, RuntimeError, subprocess.SubprocessError):
            finish(run, "failed", None)
            save(path, record)
            raise
        output(dict(task=args.name, run=number, status="queued", worktree=record["worktree"],
                    branch=record["branch"], log=run["log"]))
        return number


def agent_events(process, source, stop_requested):
    """Read complete lines while the CLI runs, without waiting on its descendants."""
    end = None
    interrupt_at = None
    while True:
        if process.poll() is None and stop_requested():
            if interrupt_at is None:
                process.terminate()
                interrupt_at = time.monotonic()
            elif time.monotonic() - interrupt_at >= 2:
                process.kill()
        position = source.tell()
        if end is None and process.poll() is not None:
            end = os.fstat(source.fileno()).st_size
        if end is not None:
            if position >= end:
                return
            yield source.readline(end - position)
            continue
        line = source.readline()
        if line.endswith(b"\n"):
            yield line
        else:
            source.seek(position)
            time.sleep(0.1)


def run_agent(name, number):
    stopping = False

    def on_stop(_signum, _frame):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, on_stop)
    signal.signal(signal.SIGINT, on_stop)
    path = task_path(name)
    with locked():
        record = task(name)
        run = record["runs"][number - 1]
        if run["status"] in TERMINAL:
            return
        run["status"] = "running"
        save(path, record)
    log_path = Path(run["log"])
    exit_code = 1
    failure = None
    process_runner = run.get("runner") == "process"
    with log_path.open("ab", buffering=0) as log, (log_path.parent / "stderr.log").open("ab", buffering=0) as err:
        try:
            if process_runner:
                runner.become_subreaper()
            argv = build(record["agent"], record["session_id"], record["session_file"], config(),
                         read_only=record["read_only"])
            with (log_path.parent / "prompt.txt").open("rb") as stdin:
                if not stopping:
                    with log_path.open("rb") as source, subprocess.Popen(
                        argv, cwd=record["worktree"], stdin=stdin, stdout=log, stderr=err
                    ) as process:
                        for line in agent_events(process, source, lambda: stopping):
                            try:
                                event = json.loads(line)
                            except (ValueError, UnicodeError):
                                continue
                            if not isinstance(event, dict):
                                continue
                            failure = failure_from_event(record["agent"], event) or failure
                            identifier = session_from_event(record["agent"], event)
                            if identifier and not record["session_id"]:
                                with locked():
                                    record = task(name)
                                    record["session_id"] = identifier
                                    save(path, record)
                        exit_code = process.wait()
                        if failure:
                            err.write(f"Agent reported failure: {failure}\n".encode())
                            exit_code = exit_code or 1
        except Exception as error:
            err.write(f"{type(error).__name__}: {error}\n".encode())
            exit_code = 1
        finally:
            if process_runner:
                try:
                    runner.clean_children()
                except (OSError, RuntimeError) as error:
                    err.write(f"{type(error).__name__}: {error}\n".encode())
                    exit_code = 1
    with locked():
        record = task(name)
        run = record["runs"][number - 1]
        session_file = Path(record["session_file"])
        if not record["session_id"] and session_file.is_file():
            try:
                with session_file.open("rb") as file:
                    header = json.loads(file.readline())
                if isinstance(header, dict):
                    record["session_id"] = session_from_event(record["agent"], header)
            except (ValueError, OSError):
                pass
        if exit_code == 0 and not stopping and not record["session_id"]:
            with (log_path.parent / "stderr.log").open("ab") as err:
                err.write(b"Agent exited without a resumable session identifier.\n")
            exit_code = 1
        status = "stopped" if stopping or run.get("stop_requested") else "completed" if exit_code == 0 else "failed"
        finish(run, status, exit_code)
        save(path, record)


def stop(name):
    with locked():
        record = task(name)
        reconcile(record)
        run = record["runs"][-1]
        if run["status"] in TERMINAL:
            output(event(record, run))
            return
        run["stop_requested"] = True
        save(task_path(name), record)
    if run.get("runner", "systemd") == "process":
        if "pid" in run:
            runner.stop_process(run)
        deadline = time.monotonic() + 12
        while "pid" in run and runner.process_active(run) and time.monotonic() < deadline:
            time.sleep(0.1)
        if "pid" in run and runner.process_active(run):
            raise RuntimeError("Timed out stopping the background supervisor.")
        result = None
    else:
        result = subprocess.run(["systemctl", "--user", "stop", run["unit"]], capture_output=True, text=True, timeout=12)
    with locked():
        record = task(name)
        current = record["runs"][run["number"] - 1]
        reconcile(record)
        if current["status"] not in TERMINAL:
            if result is not None and result.returncode:
                raise RuntimeError(result.stderr.strip() or "Could not stop the task service.")
            finish(current, "stopped", None)
            save(task_path(name), record)
        output(event(record, current))


def event(record, run):
    return dict(task=record["name"], agent=record["agent"], run=run["number"], status=run["status"],
                finished_at=str(run["finished_at"]) if run.get("finished_at") else None,
                returncode=run.get("returncode"),
                session_id=record["session_id"], worktree=record["worktree"], log=run["log"])


def wait_for(name, number, timeout):
    deadline = time.monotonic() + timeout if timeout else None
    while True:
        with locked():
            record = task(name)
            reconcile(record)
            number = number or record["runs"][-1]["number"]
            if number < 1 or number > len(record["runs"]):
                raise RuntimeError(f"Unknown run: {number}")
            run = record["runs"][number - 1]
            if run["status"] in TERMINAL:
                output(event(record, run))
                return
        if deadline and time.monotonic() >= deadline:
            raise RuntimeError(f"Timed out waiting for {name} run {number}.")
        time.sleep(0.25)


def keepalive(timeout):
    """Keep a WSL invocation attached until the currently active queue drains."""
    deadline = time.monotonic() + timeout if timeout else None
    while True:
        with locked():
            records = tasks()
            for record in records:
                reconcile(record)
            if all(record["runs"][-1]["status"] in TERMINAL for record in records):
                return
        if deadline and time.monotonic() >= deadline:
            raise RuntimeError("Timed out waiting for active tasks to drain.")
        time.sleep(0.5)


def doctor():
    settings = config()
    paths = {"git": shutil.which("git")}
    for name in ("codex", "pi"):
        paths[name] = shutil.which(os.path.expanduser(settings.get(name, {}).get("command", name)))
    output(dict(runner=runner.backend(settings), python=sys.version.split()[0], commands=paths,
                quota_gate=quota.enabled(settings), config=str(CONFIG), state=str(ROOT)))
    return 0 if paths["git"] else 1


def positive_timeout(value):
    timeout = float(value)
    if not math.isfinite(timeout) or timeout <= 0:
        raise argparse.ArgumentTypeError("timeout must be a finite, positive number")
    return timeout


def watch(after, once, timeout):
    after = time.time_ns() if after is None else after
    deadline = time.monotonic() + timeout if timeout else None
    while True:
        with locked():
            records = tasks()
            for record in records:
                reconcile(record)
            events = [event(record, run) for record in records for run in record["runs"]
                      if run.get("finished_at", 0) > after]
        for item in sorted(events, key=lambda item: int(item["finished_at"])):
            output(item)
            after = int(item["finished_at"])
            if once:
                return
        if deadline and time.monotonic() >= deadline:
            raise RuntimeError("Timed out waiting for a completion event.")
        time.sleep(0.35)


def verify(name):
    with locked():
        record = task(name)
        reconcile(record)
        if record["runs"][-1]["status"] not in TERMINAL:
            raise RuntimeError("Wait for the worker to exit before checking its changes.")
        worktree = record["worktree"]
        changes = (
            ["diff", "--name-only", "--no-renames", "-z", record["base"], "HEAD", "--"],
            ["diff", "--name-only", "--no-renames", "-z", record["base"], "--"],
            ["diff", "--cached", "--name-only", "--no-renames", "-z", record["base"], "--"],
            ["ls-files", "--others", "--exclude-standard", "-z"],
        )
        names = set()
        for query in changes:
            paths = subprocess.check_output(["git", "-C", worktree, *query]).decode(errors="surrogateescape")
            names.update(filter(None, paths.split("\0")))
    outside = sorted(name for name in names if not any(
        name == allowed or name.startswith(allowed + "/") for allowed in record["allowed_paths"]
    ))
    output(dict(task=record["name"], base=record["base"], worktree=worktree,
                changed=sorted(names), outside_scope=outside))
    return 1 if outside else 0


def parser():
    cli = argparse.ArgumentParser(description=__doc__)
    subs = cli.add_subparsers(dest="command", required=True)
    start = subs.add_parser("start", help="Start a new task in a separate worktree.")
    start.add_argument("name")
    start.add_argument("--agent", choices=("codex", "pi", "deepseek"), required=True)
    start.add_argument("--repo", default=".")
    start.add_argument("--base", default="HEAD")
    start.add_argument("--worktree", help="Use a separate worktree already created for this task.")
    start.add_argument("--read-only", action="store_true")
    start.add_argument("--allow-path", action="append", default=[])
    resume = subs.add_parser("resume", help="Send a new prompt to the original agent session.")
    resume.add_argument("name")
    retry = subs.add_parser("retry", help="Restart a failed launch that never saved a session.")
    retry.add_argument("name")
    for sub in (start, resume, retry):
        group = sub.add_mutually_exclusive_group(required=True)
        group.add_argument("--prompt")
        group.add_argument("--prompt-file")
        sub.add_argument("--wait", action="store_true", help="Stay attached until this run finishes.")
    for name in ("status", "stop", "verify", "wait"):
        sub = subs.add_parser(name)
        sub.add_argument("name")
    subs.choices["wait"].add_argument("--run", type=int)
    subs.choices["wait"].add_argument("--timeout", type=positive_timeout)
    watcher = subs.add_parser("watch", help="Follow durable task-completion events as JSON lines.")
    watcher.add_argument("--after", type=int, help="Replay events after this finished_at nanosecond cursor. 0 replays all.")
    watcher.add_argument("--once", action="store_true")
    watcher.add_argument("--timeout", type=positive_timeout)
    keeper = subs.add_parser("keepalive", help="Keep WSL attached until the active queues drain.")
    keeper.add_argument("--timeout", type=positive_timeout)
    subs.add_parser("list")
    subs.add_parser("quota")
    subs.add_parser("doctor", help="Show the available runners and agent executables.")
    agent = subs.add_parser("agent", help="Open an installed agent CLI for login or configuration.")
    agent.add_argument("agent", choices=("codex", "pi"))
    agent.add_argument("arguments", nargs=argparse.REMAINDER)
    worker = subs.add_parser("_run", help=argparse.SUPPRESS)
    worker.add_argument("name")
    worker.add_argument("number", type=int)
    return cli


def main():
    os.umask(0o077)
    args = parser().parse_args()
    if args.command in ("start", "resume", "retry"):
        number = dispatch(args)
        if args.wait:
            wait_for(args.name, number, None)
    elif args.command == "_run":
        run_agent(args.name, args.number)
    elif args.command == "stop":
        stop(args.name)
    elif args.command == "wait":
        wait_for(args.name, args.run, args.timeout)
    elif args.command == "watch":
        watch(args.after, args.once, args.timeout)
    elif args.command == "keepalive":
        keepalive(args.timeout)
    elif args.command == "doctor":
        return doctor()
    elif args.command == "agent":
        argv = agent_command(args.agent, config()) + args.arguments
        os.execvp(argv[0], argv)
    elif args.command == "verify":
        return verify(args.name)
    elif args.command == "quota":
        output(quota.quota(config()))
    else:
        with locked():
            records = tasks() if args.command == "list" else [task(args.name)]
            for record in records:
                reconcile(record)
            output(records if args.command == "list" else records[0])
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (RuntimeError, ValueError, OSError, subprocess.SubprocessError) as error:
        print(f"agent-delegate: {error}", file=sys.stderr)
        sys.exit(1)
