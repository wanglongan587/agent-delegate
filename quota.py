"""Read the Codex subscription quota through the local CLI's app server."""

import json
import os
import selectors
import subprocess
import time

from adapters import codex_command


def enabled(config):
    # Existing configurations explicitly selected an app-server command.
    value = config.get("quota_gate", "quota_command" in config)
    if type(value) is not bool:
        raise RuntimeError("quota_gate must be true or false.")
    return value


def _read_result(proc, selector, request_id, deadline):
    pending = bytearray()
    while time.monotonic() < deadline:
        while b"\n" in pending:
            line, _, rest = pending.partition(b"\n")
            pending = rest
            try:
                message = json.loads(line)
            except (ValueError, UnicodeError):
                continue
            if isinstance(message, dict) and message.get("id") == request_id:
                result = message.get("result")
                if not isinstance(result, dict):
                    error = message.get("error")
                    code = error.get("code") if isinstance(error, dict) else None
                    detail = f" (RPC {code})" if type(code) is int else ""
                    raise RuntimeError(f"Codex app-server refused quota request{detail}")
                return result
        remaining = max(0, deadline - time.monotonic())
        if not selector.select(remaining):
            break
        chunk = os.read(proc.stdout.fileno(), 65536)
        if not chunk:
            raise RuntimeError("Codex app-server exited before answering the quota request")
        pending.extend(chunk)
        if len(pending) > 2 * 1024 * 1024:
            raise RuntimeError("Codex app-server quota response exceeded 2 MiB")
    raise RuntimeError("Codex app-server quota request timed out")


def _send(proc, method, request_id=None, params=None):
    request = {"method": method}
    if request_id is not None:
        request["id"] = request_id
    if params is not None:
        request["params"] = params
    proc.stdin.write(json.dumps(request).encode("utf-8") + b"\n")
    proc.stdin.flush()


def _quota_result(config):
    command = config.get("quota_command")
    if command is None:
        command = [*codex_command(config), "app-server"]
    if not isinstance(command, list) or not command or not all(
        isinstance(arg, str) and arg for arg in command
    ):
        raise RuntimeError("quota_command must be a nonempty array of command arguments")
    timeout = config.get("quota_timeout_seconds", 12)
    if type(timeout) not in (int, float) or not 0 < timeout <= 120:
        raise RuntimeError("quota_timeout_seconds must be between 0 and 120")

    try:
        with subprocess.Popen(
            command,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        ) as proc, selectors.DefaultSelector() as selector:
            try:
                deadline = time.monotonic() + timeout
                selector.register(proc.stdout, selectors.EVENT_READ)
                _send(proc, "initialize", 1, {
                    "clientInfo": {"name": "agent-delegate", "version": "1.0.0"},
                })
                _read_result(proc, selector, 1, deadline)
                _send(proc, "initialized", params={})
                _send(proc, "account/rateLimits/read", 2)
                return _read_result(proc, selector, 2, deadline)
            finally:
                proc.stdin.close()
                try:
                    proc.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    proc.terminate()
                    try:
                        proc.wait(timeout=1)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait()
    except OSError as error:
        raise RuntimeError("Unable to communicate with the local Codex app-server") from error


def _window(name, data):
    if not isinstance(data, dict):
        raise RuntimeError("Malformed Codex quota window")
    used = data.get("usedPercent")
    if type(used) not in (int, float) or not 0 <= used <= 100:
        raise RuntimeError("Codex quota response did not provide valid usage percentages")
    reset = data.get("resetsAt")
    duration = data.get("windowDurationMins")
    return {
        "name": name,
        "used_percent": used,
        "resets_at": reset if type(reset) is int and reset > 0 else None,
        "window_minutes": duration if type(duration) is int and duration > 0 else None,
    }


def _parallel_limit(window, now):
    used = window["used_percent"]
    if used >= 85:
        return 1
    if used >= 70:
        limit = 2
    elif used >= 50:
        limit = 3
    else:
        limit = 4
    reset = window["resets_at"]
    if reset is not None and 0 < reset - now <= 30 * 60:
        return min(4, limit + 1)
    return limit


def quota(config):
    """Return sanitized quota information and a conservative admission decision."""
    threshold = config.get("quota_block_percent", 95)
    if type(threshold) not in (int, float) or not 0 < threshold <= 100:
        raise RuntimeError("quota_block_percent must be greater than 0 and at most 100")
    parallel = config.get("quota_max_parallel", 4)
    if type(parallel) is not int or parallel < 1:
        raise RuntimeError("quota_max_parallel must be a positive integer")

    result = _quota_result(config)
    buckets = result.get("rateLimitsByLimitId")
    bucket = buckets.get("codex") if isinstance(buckets, dict) else None
    if bucket is None:
        bucket = result.get("rateLimits")
    if not isinstance(bucket, dict):
        raise RuntimeError("Codex app-server did not return a quota bucket")
    windows = [
        _window(name, bucket[name])
        for name in ("primary", "secondary")
        if bucket.get(name) is not None
    ]
    if not windows:
        raise RuntimeError("Codex app-server did not return any quota windows")

    highest = max(window["used_percent"] for window in windows)
    blocked_reason = None
    if result.get("ordinaryUsageAllowed") is False or bucket.get("rateLimitReachedType"):
        blocked_reason = "Codex reports a reached quota limit"
    elif highest >= threshold:
        blocked_reason = f"Codex quota is {highest:g}% used (stop threshold {threshold:g}%)"

    now = time.time()
    available = min(_parallel_limit(window, now) for window in windows)
    return {
        "windows": windows,
        "block_percent": threshold,
        "max_parallel": 0 if blocked_reason else min(parallel, available),
        "blocked_reason": blocked_reason,
    }


def check(config, active_count):
    """Reject new launches if Codex quota is exhausted or the active cap is met."""
    snapshot = quota(config)
    if snapshot["blocked_reason"]:
        raise RuntimeError(snapshot["blocked_reason"])
    if active_count >= snapshot["max_parallel"]:
        raise RuntimeError(
            f"Quota allows {snapshot['max_parallel']} concurrent jobs; {active_count} already active"
        )
    return snapshot
