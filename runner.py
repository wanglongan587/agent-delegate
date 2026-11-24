"""Background worker lifecycle on Linux, with or without a systemd user bus."""

import ctypes
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import time


PASSTHROUGH = (
    "OPENAI_API_KEY", "CODEX_HOME", "CODEX_SQLITE_HOME", "PI_CODING_AGENT_DIR",
    "ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy",
    "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE",
)


def backend(settings):
    choice = settings.get("runner", "auto")
    if choice not in ("auto", "systemd", "process"):
        raise RuntimeError("runner must be auto, systemd or process.")
    available = False
    if choice != "process" and shutil.which("systemd-run") and shutil.which("systemctl"):
        try:
            available = subprocess.run(
                ["systemctl", "--user", "show-environment"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3,
            ).returncode == 0
        except subprocess.TimeoutExpired:
            pass
    if available:
        return "systemd"
    if choice == "systemd":
        raise RuntimeError("The systemd user bus is unavailable. Run doctor or choose runner=process.")
    if not hasattr(os, "pidfd_open") or not Path("/proc/sys/kernel/random/boot_id").is_file():
        raise RuntimeError("The process runner requires Linux with pidfds (kernel 5.3+, Python 3.9+).")
    try:
        os.close(os.pidfd_open(os.getpid()))
    except OSError as error:
        raise RuntimeError("This Linux environment does not provide usable pidfds.") from error
    return "process"


def environment_keys(settings):
    extra = settings.get("pass_environment", [])
    if not isinstance(extra, list) or not all(
        isinstance(key, str) and re.fullmatch(r"[a-zA-Z_][a-zA-Z_0-9]*", key) for key in extra
    ):
        raise RuntimeError("pass_environment must be an array of environment variable names.")
    reserved = {"HOME", "PATH", "AGENT_DELEGATE_HOME", "AGENT_DELEGATE_CONFIG"}
    return sorted(({*PASSTHROUGH, *extra} - reserved).intersection(os.environ))


def read_environment(path):
    """Portable subset of systemd EnvironmentFile syntax for the process backend."""
    values = {}
    for index, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith(("#", ";")):
            continue
        key, separator, value = line.partition("=")
        value = value.strip()
        if not separator or not re.fullmatch(r"[a-zA-Z_][a-zA-Z_0-9]*", key.strip()) or "\\" in value:
            raise RuntimeError(f"{path}:{index}: use plain KEY=value or systemd EnvironmentFile syntax with systemd.")
        if value.startswith(("'", '"')):
            if len(value) < 2 or not value.endswith(value[0]):
                raise RuntimeError(f"{path}:{index}: unmatched quote.")
            value = value[1:-1]
        values[key.strip()] = value
    return values


def process_start(pid):
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1].split()
    except FileNotFoundError:
        return None
    return fields[19] if fields[0] not in ("Z", "X") else None


def boot_id():
    return Path("/proc/sys/kernel/random/boot_id").read_text().strip()


def process_active(run):
    return (run["boot_id"] == boot_id()
            and process_start(run["pid"]) == run["process_start"])


def stop_process(run):
    try:
        descriptor = os.pidfd_open(run["pid"])
    except ProcessLookupError:
        return
    try:
        if process_active(run):
            try:
                signal.pidfd_send_signal(descriptor, signal.SIGTERM)
            except ProcessLookupError:
                pass
    finally:
        os.close(descriptor)


def become_subreaper():
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
        raise OSError(ctypes.get_errno(), "Cannot supervise background descendants")


def clean_children():
    """Kill and reap adopted children, including descendants that created a session."""
    source = Path(f"/proc/self/task/{os.getpid()}/children")
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        try:
            while os.waitpid(-1, os.WNOHANG)[0]:
                pass
        except ChildProcessError:
            return
        for pid in source.read_text().split():
            try:
                os.kill(int(pid), signal.SIGKILL)
            except ProcessLookupError:
                pass
        time.sleep(0.03)
    raise RuntimeError("Background descendants did not exit.")
