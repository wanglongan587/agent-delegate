"""Non-interactive adapters for the local coding-agent CLIs."""

import ipaddress
import json
import os
from pathlib import Path
import subprocess


def codex_command(config):
    """Select the existing Codex login and optional proxy."""
    options = config.get("codex", {})
    command = [os.path.expanduser(options.get("command", "codex"))]
    environment = []
    if home := options.get("home"):
        environment.append(f"CODEX_HOME={os.path.expanduser(home)}")
    if sqlite_home := options.get("sqlite_home"):
        environment.append(f"CODEX_SQLITE_HOME={os.path.expanduser(sqlite_home)}")
    if port := options.get("wsl_host_proxy_port"):
        if not isinstance(port, int) or not 1 <= port <= 65535:
            raise RuntimeError("codex.wsl_host_proxy_port must be a TCP port.")
        routes = json.loads(subprocess.check_output(["ip", "-j", "-4", "route", "show", "default"], timeout=3))
        gateway = next((route["gateway"] for route in routes if "gateway" in route), None)
        if not gateway:
            raise RuntimeError("No WSL default gateway found for the Codex proxy.")
        proxy = f"http://{ipaddress.IPv4Address(gateway)}:{port}"
        environment.extend(f"{key}={proxy}" for key in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"))
    return ["/usr/bin/env", *environment, *command] if environment else command


def agent_command(agent, config):
    if agent == "codex":
        return codex_command(config)
    options = config.get(agent, {})
    pi = options.get("command") or config.get("pi", {}).get("command", "pi")
    return [os.path.expanduser(pi)]


def build(agent, session_id, session_file, config, *, read_only=False):
    """Build argv. Each CLI reads the prompt from stdin in the task worktree."""
    options = config.get(agent, {})
    model = options.get("model")
    if agent == "codex":
        sandbox = "read-only" if read_only else "workspace-write"
        command = [*agent_command(agent, config), "-a", "never", "-s", sandbox, "exec"]
        if session_id:
            command.append("resume")
        command.append("--json")
        if model:
            command.extend(["--model", model])
        if session_id:
            command.append(session_id)
        return [*command, "-"]

    if agent not in ("pi", "deepseek"):
        raise ValueError(f"unknown agent: {agent}")

    command = [*agent_command(agent, config), "--offline", "--mode", "json",
               "--session", str(Path(session_file).absolute())]
    if agent == "deepseek" and not model:
        if "quota_command" in config and "quota_gate" not in config:
            model = "bluezone/deepseek-v4-flash"
        else:
            raise RuntimeError("Set deepseek.model to a configured Pi provider/model. Run pi --list-models deepseek.")
    if model:
        command.extend(["--model", model])
    if read_only:
        command.extend(["--no-extensions", "--no-mcp", "--tools", "read,grep,find,ls"])
    return command


def session_from_event(agent, event):
    if agent == "codex" and event.get("type") == "thread.started":
        value = event.get("thread_id")
    elif agent in ("pi", "deepseek") and event.get("type") == "session":
        value = event.get("id")
    else:
        return None
    return value if isinstance(value, str) and value and not value.startswith("-") else None


def failure_from_event(agent, event):
    """Detect turn failures even when a JSON-mode CLI exits with status zero."""
    if agent == "codex" and event.get("type") == "turn.failed":
        return "Codex reported a failed turn"
    if agent not in ("pi", "deepseek") or event.get("type") != "agent_end":
        return None
    messages = event.get("messages")
    if not isinstance(messages, list):
        return None
    for message in reversed(messages):
        if isinstance(message, dict) and message.get("role") == "assistant":
            reason = message.get("stopReason")
            if reason in ("error", "aborted", "length"):
                return f"{agent} assistant turn ended with {reason}"
            break
    return None
