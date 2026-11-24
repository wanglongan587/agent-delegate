#!/usr/bin/env python3
"""Check the installed Pi CLI, its session format and the DeepSeek adapter offline."""

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading


class ModelFixture(BaseHTTPRequestHandler):
    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(payload)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for delta, reason in (({"role": "assistant", "content": "fixture response"}, None), ({}, "stop")):
            chunk = {
                "id": "fixture",
                "object": "chat.completion.chunk",
                "created": 1,
                "model": payload["model"],
                "choices": [{"index": 0, "delta": delta, "finish_reason": reason}],
            }
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")

    def log_message(self, *_):
        pass


def checked(argv, **kwargs):
    return subprocess.run(argv, check=True, capture_output=True, text=True, timeout=25, **kwargs).stdout


def integration(entry):
    with tempfile.TemporaryDirectory(prefix="agent-delegate-pi-") as scratch, \
            ThreadingHTTPServer(("127.0.0.1", 0), ModelFixture) as server:
        root = Path(scratch)
        repo, profile = root / "repo", root / "pi"
        profile.mkdir()
        (profile / "models.json").write_text(json.dumps({"providers": {"fixture": {
            "baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
            "api": "openai-completions", "apiKey": "local-fixture",
            "models": [{"id": "deepseek-fixture"}],
        }}}))
        config = root / "config.json"
        config.write_text(json.dumps({
            "quota_gate": False, "runner": "process",
            "pi": {"model": "fixture/deepseek-fixture"},
            "deepseek": {"model": "fixture/deepseek-fixture"},
        }))
        env = dict(os.environ, AGENT_DELEGATE_HOME=str(root / "state"), AGENT_DELEGATE_CONFIG=str(config),
                   PI_CODING_AGENT_DIR=str(profile), NO_PROXY="127.0.0.1", no_proxy="127.0.0.1")
        checked(["git", "init", "-q", str(repo)])
        checked(["git", "-C", str(repo), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                 "commit", "--allow-empty", "-qm", "baseline"])

        def cli(*args):
            return [json.loads(line) for line in checked([entry, *args], env=env).splitlines()]

        server.requests = []
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            for agent in ("pi", "deepseek"):
                _, first = cli("start", agent, "--agent", agent, "--repo", str(repo), "--read-only",
                               "--prompt", f"first turn for {agent}", "--wait")
                assert first["status"] == "completed", Path(first["log"]).with_name("stderr.log").read_text()
                _, second = cli("resume", agent, "--prompt", f"follow-up for {agent}", "--wait")
                assert second["status"] == "completed", Path(second["log"]).with_name("stderr.log").read_text()
                assert second["session_id"] == first["session_id"]
                assert second["worktree"] == first["worktree"]
                assert not cli("verify", agent)[0]["changed"]
        finally:
            server.shutdown()
            thread.join()
        assert len(server.requests) == 4
        for request, agent in zip(server.requests[1::2], ("pi", "deepseek")):
            user_text = [json.dumps(message["content"]) for message in request["messages"] if message["role"] == "user"]
            assert any(f"first turn for {agent}" in text for text in user_text), user_text
            assert any(f"follow-up for {agent}" in text for text in user_text), user_text
        print("PASS: the installed Pi CLI and DeepSeek adapter each completed and resumed the same session.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("entry", help="Path to agent-delegate with Pi installed")
    integration(parser.parse_args().entry)
