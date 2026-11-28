#!/usr/bin/env python3
"""Thin Linux PR_SET_CHILD_SUBREAPER process-tree wrapper for @agent-delegate/daemon.

Stdlib-only helper that:
- Sets PR_SET_CHILD_SUBREAPER on itself so orphaned/setsid descendants reparent to this process.
- Spawns the target command inheriting stdin/stdout/stderr FDs directly (writes ZERO bytes to stdout).
- Places the target in its own process group (process_group=0).
- On SIGTERM/SIGINT/SIGUSR1 OR natural main-child exit with surviving descendants, sweeps all
  descendants via both /proc/<pid>/task/*/children and /proc/[0-9]*/stat (parsed via rindex(')')),
  escalating SIGTERM -> grace -> SIGKILL and reaping every child via waitpid.
"""

from __future__ import annotations

import ctypes
import errno
import os
import select
import signal
import subprocess
import sys
import time
from typing import Dict, List, Optional, Set, Tuple

PR_SET_CHILD_SUBREAPER = 36
DEAD_PROC_STATES = (b"Z", b"X", b"x")


def set_child_subreaper() -> None:
    libc = ctypes.CDLL(None, use_errno=True)
    libc.prctl.argtypes = [
        ctypes.c_int,
        ctypes.c_ulong,
        ctypes.c_ulong,
        ctypes.c_ulong,
        ctypes.c_ulong,
    ]
    libc.prctl.restype = ctypes.c_int
    res = libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)
    if res != 0:
        err = ctypes.get_errno()
        sys.stderr.write(
            f"subreaper-wrapper: prctl(PR_SET_CHILD_SUBREAPER) failed with errno={err}\n"
        )
        sys.stderr.flush()
        sys.exit(125)


def parse_args(argv: List[str]) -> Tuple[int, int, List[str]]:
    grace_ms = 3000
    natural_exit_grace_ms = 500
    i = 0
    n = len(argv)
    while i < n:
        arg = argv[i]
        if arg == "--":
            cmd = argv[i + 1 :]
            if not cmd:
                sys.stderr.write("subreaper-wrapper: missing command after '--'\n")
                sys.stderr.flush()
                sys.exit(125)
            return grace_ms, natural_exit_grace_ms, cmd
        if arg == "--grace-ms" and i + 1 < n:
            try:
                grace_ms = max(0, int(argv[i + 1]))
            except ValueError:
                sys.stderr.write(f"subreaper-wrapper: invalid --grace-ms: {argv[i + 1]}\n")
                sys.stderr.flush()
                sys.exit(125)
            i += 2
            continue
        if arg == "--natural-exit-grace-ms" and i + 1 < n:
            try:
                natural_exit_grace_ms = max(0, int(argv[i + 1]))
            except ValueError:
                sys.stderr.write(
                    f"subreaper-wrapper: invalid --natural-exit-grace-ms: {argv[i + 1]}\n"
                )
                sys.stderr.flush()
                sys.exit(125)
            i += 2
            continue
        sys.stderr.write(f"subreaper-wrapper: unexpected argument: {arg}\n")
        sys.stderr.flush()
        sys.exit(125)

    sys.stderr.write("subreaper-wrapper: expected '-- <command> [args...]'\n")
    sys.stderr.flush()
    sys.exit(125)


def drain_pipe(fd: int) -> None:
    while True:
        try:
            data = os.read(fd, 4096)
            if not data:
                return
        except BlockingIOError:
            return
        except OSError as exc:
            if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR):
                if exc.errno == errno.EINTR:
                    continue
                return
            return


def read_proc_stat_state_ppid(pid: int) -> Optional[Tuple[bytes, int]]:
    try:
        with open(f"/proc/{pid}/stat", "rb") as fh:
            raw = fh.read()
    except OSError:
        return None
    try:
        rparen = raw.rindex(b")")
    except ValueError:
        return None
    rest = raw[rparen + 1 :].strip().split()
    if len(rest) < 2:
        return None
    try:
        ppid = int(rest[1])
    except ValueError:
        return None
    return rest[0], ppid


def read_task_children(pid: int) -> List[int]:
    result: List[int] = []
    task_dir = f"/proc/{pid}/task"
    try:
        tids = os.listdir(task_dir)
    except OSError:
        return result
    for tid in tids:
        children_path = f"{task_dir}/{tid}/children"
        try:
            with open(children_path, "rb") as fh:
                raw = fh.read()
        except OSError:
            continue
        for token in raw.split():
            try:
                child_pid = int(token)
                if child_pid > 0:
                    result.append(child_pid)
            except ValueError:
                continue
    return result


def list_live_descendants(root_pid: int) -> List[int]:
    children_by_ppid: Dict[int, Set[int]] = {}
    states: Dict[int, bytes] = {}

    try:
        entries = os.listdir("/proc")
    except OSError:
        entries = []

    for entry in entries:
        if not entry.isdigit():
            continue
        pid = int(entry)
        parsed = read_proc_stat_state_ppid(pid)
        if parsed is None:
            continue
        state, ppid = parsed
        states[pid] = state
        children_by_ppid.setdefault(ppid, set()).add(pid)

    visited: Set[int] = {root_pid}
    queue: List[int] = [root_pid]
    descendants: List[int] = []

    while queue:
        current = queue.pop()
        candidates: Set[int] = set(children_by_ppid.get(current, ()))
        for child_pid in read_task_children(current):
            candidates.add(child_pid)

        for child_pid in candidates:
            if child_pid in visited or child_pid <= 1:
                continue
            visited.add(child_pid)
            state = states.get(child_pid)
            if state is None:
                parsed = read_proc_stat_state_ppid(child_pid)
                if parsed is None:
                    continue
                state = parsed[0]
                states[child_pid] = state
            queue.append(child_pid)
            if state not in DEAD_PROC_STATES:
                descendants.append(child_pid)

    return descendants


def wait_status_to_popen_returncode(status: int) -> int:
    if os.WIFEXITED(status):
        return os.WEXITSTATUS(status)
    if os.WIFSIGNALED(status):
        return -os.WTERMSIG(status)
    return 1


def wait_status_to_exit_code(status: int) -> int:
    if os.WIFEXITED(status):
        return os.WEXITSTATUS(status)
    if os.WIFSIGNALED(status):
        return 128 + os.WTERMSIG(status)
    return 1


def safe_kill(pid: int, sig: int) -> None:
    if pid <= 1:
        return
    try:
        os.kill(pid, sig)
    except (ProcessLookupError, PermissionError, OSError):
        pass


def safe_killpg(pgid: int, sig: int) -> None:
    if pgid <= 1:
        return
    try:
        os.killpg(pgid, sig)
    except (ProcessLookupError, PermissionError, OSError):
        pass


def main() -> int:
    grace_ms, natural_exit_grace_ms, cmd = parse_args(sys.argv[1:])
    set_child_subreaper()

    my_pid = os.getpid()
    wake_r, wake_w = os.pipe()
    os.set_blocking(wake_r, False)
    os.set_blocking(wake_w, False)
    old_wakeup_fd = signal.set_wakeup_fd(wake_w, warn_on_full_buffer=False)

    stop_signal: Optional[int] = None
    force_kill_now = False

    def handle_sigchld(_signum: int, _frame: object) -> None:
        pass

    def handle_stop(signum: int, _frame: object) -> None:
        nonlocal stop_signal
        if stop_signal is None:
            stop_signal = signum

    def handle_force_kill(_signum: int, _frame: object) -> None:
        nonlocal stop_signal, force_kill_now
        force_kill_now = True
        if stop_signal is None:
            stop_signal = signal.SIGTERM

    signal.signal(signal.SIGCHLD, handle_sigchld)
    signal.signal(signal.SIGTERM, handle_stop)
    signal.signal(signal.SIGINT, handle_stop)
    signal.signal(signal.SIGUSR1, handle_force_kill)

    proc: Optional[subprocess.Popen[bytes]] = None
    main_pid = -1
    main_exited = False
    main_status: Optional[int] = None
    no_children = False

    def reap_nonblocking() -> None:
        nonlocal main_exited, main_status, no_children
        while True:
            try:
                pid, status = os.waitpid(-1, os.WNOHANG)
            except ChildProcessError:
                no_children = True
                return
            except InterruptedError:
                continue
            if pid == 0:
                no_children = False
                return
            if pid == main_pid:
                main_exited = True
                main_status = status
                if proc is not None:
                    proc.returncode = wait_status_to_popen_returncode(status)

    def wait_wakeup(timeout_sec: float) -> None:
        if timeout_sec <= 0:
            return
        try:
            ready, _, _ = select.select([wake_r], [], [], timeout_sec)
            if ready:
                drain_pipe(wake_r)
        except InterruptedError:
            drain_pipe(wake_r)
        except OSError:
            pass

    def terminate_tree(phase_grace_ms: int) -> None:
        reap_nonblocking()
        descendants = list_live_descendants(my_pid)
        if no_children and not descendants:
            return

        # Phase 1: SIGTERM to target process group and all discovered descendants
        if phase_grace_ms > 0 and not force_kill_now:
            if main_pid > 1 and main_pid != my_pid:
                safe_killpg(main_pid, signal.SIGTERM)
            for desc_pid in descendants:
                if desc_pid != my_pid:
                    safe_kill(desc_pid, signal.SIGTERM)

            deadline = time.monotonic() + (phase_grace_ms / 1000.0)
            while not force_kill_now:
                reap_nonblocking()
                descendants = list_live_descendants(my_pid)
                if no_children and not descendants:
                    return
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                wait_wakeup(min(remaining, 0.025))

        # Phase 2: SIGKILL sweep loop until zero descendants and ECHILD (bounded 5s safety cap)
        kill_deadline = time.monotonic() + 5.0
        while True:
            if main_pid > 1 and main_pid != my_pid:
                safe_killpg(main_pid, signal.SIGKILL)
            descendants = list_live_descendants(my_pid)
            for desc_pid in descendants:
                if desc_pid != my_pid:
                    safe_kill(desc_pid, signal.SIGKILL)
            reap_nonblocking()
            descendants = list_live_descendants(my_pid)
            if no_children and not descendants:
                return
            remaining = kill_deadline - time.monotonic()
            if remaining <= 0:
                return
            wait_wakeup(min(remaining, 0.02))

    try:
        if stop_signal is not None or force_kill_now:
            return 128 + (stop_signal if stop_signal is not None else signal.SIGTERM)

        try:
            popen_kwargs: Dict[str, object] = {
                "stdin": None,
                "stdout": None,
                "stderr": None,
                "close_fds": True,
                "restore_signals": True,
            }
            if sys.version_info >= (3, 11):
                popen_kwargs["process_group"] = 0
            else:
                popen_kwargs["preexec_fn"] = os.setpgrp
            proc = subprocess.Popen(cmd, **popen_kwargs)  # type: ignore[arg-type]
        except FileNotFoundError as exc:
            sys.stderr.write(f"subreaper-wrapper: command not found: {cmd[0]} ({exc})\n")
            sys.stderr.flush()
            return 127
        except PermissionError as exc:
            sys.stderr.write(f"subreaper-wrapper: permission denied: {cmd[0]} ({exc})\n")
            sys.stderr.flush()
            return 126
        except OSError as exc:
            sys.stderr.write(f"subreaper-wrapper: failed to spawn {cmd[0]}: {exc}\n")
            sys.stderr.flush()
            return 126

        main_pid = proc.pid

        while not main_exited and stop_signal is None and not force_kill_now:
            reap_nonblocking()
            if main_exited or stop_signal is not None or force_kill_now:
                break
            wait_wakeup(0.25)

        if stop_signal is not None or force_kill_now:
            terminate_tree(0 if force_kill_now else grace_ms)
            if main_exited and main_status is not None:
                return wait_status_to_exit_code(main_status)
            return 128 + (stop_signal if stop_signal is not None else signal.SIGTERM)

        # Main child exited naturally: reap and sweep any surviving reparented/setsid descendants.
        reap_nonblocking()
        if not no_children or list_live_descendants(my_pid):
            terminate_tree(natural_exit_grace_ms)

        if main_status is not None:
            return wait_status_to_exit_code(main_status)
        return 0
    finally:
        if proc is not None and proc.returncode is None:
            proc.returncode = -1
        try:
            signal.set_wakeup_fd(old_wakeup_fd)
        except Exception:
            pass
        for fd in (wake_r, wake_w):
            try:
                os.close(fd)
            except OSError:
                pass


if __name__ == "__main__":
    sys.exit(main())
