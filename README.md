# Agent Delegate

在 WSL 2 或 Linux 中把编码任务交给 Codex、Pi 或 Pi 配置的 DeepSeek 模型。每项任务有独立 Git worktree、名字和持久化会话。主会话退出后可以接手、继续同一会话、检查改动范围或停止后台进程。

## 安装

从 [GitHub Release](https://github.com/wanglongan587/agent-delegate/releases/latest) 下载并解压源码包。也可以用有仓库访问权限的账号克隆仓库。安装脚本只部署到当前 Linux 用户的目录。

| 环境 | 在解压或克隆后的目录运行 |
| --- | --- |
| 已安装 WSL 的 Windows，PowerShell | `powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Agents both` |
| WSL Shell 或 Linux | `bash install.sh --agents both` |
| 已经装好 Codex 或 Pi | `bash install.sh` |
| Ubuntu、Debian、Fedora 或 openSUSE 缺少基础依赖 | `bash install.sh --install-deps --agents both` |

Windows 可以加 `-Distribution Debian` 指定发行版，加 `-InstallDeps` 安装缺少的基础包。首次启用 WSL 时，先按微软文档执行 `wsl --install`，完成重启和发行版的用户初始化，再运行安装脚本。[安装 WSL](https://learn.microsoft.com/windows/wsl/install/)

基础依赖为 Bash、Python 3.9+、Git 2.31+ 和常用 Linux 工具。`--agents` 可选 `codex`、`pi`、`both` 或 `none`。安装 Agent 时优先使用已有的 Node.js 22.19+ 和 npm，否则在 x64 或 ARM64 上下载并校验 Node.js，将它装入本次部署目录。可在联网机器安装基础工具并复制源码包，在离线机器用已有的 Agent CLI 执行 `bash install.sh`。

安装末尾会打印命令的绝对路径和诊断信息。默认入口是 `~/.local/bin/agent-delegate`，可将 `~/.local/bin` 加入 PATH。重复安装会复用相同的部署。升级后仍可访问原有任务、配置和会话，活动任务继续使用其启动时的部署目录。

## 登录和配置

按所需后端完成一次登录。将凭据交给对应 CLI，或由环境变量传入。安装命令不需要模型凭据。

- **Codex** 在 WSL 或 Linux 内运行 `agent-delegate agent codex login`，或使用已有的 Codex 配置。[Codex 非交互模式](https://learn.chatgpt.com/docs/non-interactive-mode)
- **Pi** 在同一 Linux 用户下运行 `agent-delegate agent pi`，再用 `/login` 配置模型。[Pi 文档](https://github.com/earendil-works/pi)
- **DeepSeek** 通过 Pi 使用已配置的服务商。用 `agent-delegate agent pi --list-models deepseek` 确认可用的 `provider/model`，填入配置的 `deepseek.model`。同一安装也可以用 `--agent pi` 运行 Pi 的默认模型。

可将 [config.example.json](config.example.json) 复制到 `~/.config/agent-delegate/config.json`，只保留需要的项。诊断：

```bash
~/.local/bin/agent-delegate doctor
```

从 Windows 调用时，推荐先在 WSL 中运行上面的绝对路径查询命令，再用安装器打印的 Linux 路径替换下面的 `/home/alex`。`--repo` 和 `--prompt-file` 使用 Linux 路径。

```powershell
wsl.exe -d Ubuntu --exec /home/alex/.local/bin/agent-delegate doctor
```

## 派发、续跑和验收

在 Linux 原生文件系统中克隆项目，例如 `~/projects/my-app`。Git worktree 需要已有提交。

```bash
agent-delegate start api-fix --agent pi --repo ~/projects/my-app \
  --allow-path src/api --allow-path tests/api --prompt-file ~/tasks/api-fix.md
agent-delegate status api-fix
agent-delegate wait api-fix --timeout 120
agent-delegate verify api-fix
agent-delegate resume api-fix --prompt-file ~/tasks/api-followup.md --wait
```

- `start` 默认从 `HEAD` 建立 `codex/<任务名>` 分支，也可用 `--base origin/main` 指定基线。已有同仓库的独立 worktree 可用 `--worktree` 接入。
- 用 `--read-only` 派发只读任务。写入任务至少声明一个 `--allow-path`。声明会写入提示词，`verify` 会检查相对基线的提交、暂存改动、工作区改动和未忽略的未跟踪文件。路径声明是验收规则，执行时的权限取决于 Agent、自身工具和系统用户。
- `resume` 复用原会话和 worktree。`retry` 适用于失败后尚无会话的任务。`list` 列出现有任务，`stop <任务名>` 停止当前轮次。
- `wait` 输出指定轮次的结束事件，可用 `--run 2` 和 `--timeout 120`。命令成功表示已取得事件，任务结果以 JSON 中的 `status` 为准。
- `watch` 输出实时结束事件。用 `watch --after 0` 回放，或把上一次事件的 `finished_at` 传给 `--after` 继续订阅。支持 `--once` 和 `--timeout`。在主会话里保持一次后台订阅即可接收事件。
- 在 WSL 中，`start`、`resume`、`retry` 加 `--wait` 可保持 Windows 调用连接，直到该轮结束。并行任务也可以从 Windows 保持一次 `agent-delegate keepalive` 调用直到队列清空。关闭发行版或执行 `wsl --shutdown` 会中断任务。[WSL 的 systemd 支持](https://learn.microsoft.com/windows/wsl/systemd)

主会话可以用 `verify` 初筛改动，再查看 worktree 中的 diff 并重跑项目测试。Git 提交、推送和 PR 由主会话完成。

## 运行环境和状态

配置文件默认为 `~/.config/agent-delegate/config.json`，可通过 `AGENT_DELEGATE_CONFIG` 覆盖。任务状态、提示词、会话、日志和默认 worktree 位于 `~/.local/state/agent-delegate`，可通过 `AGENT_DELEGATE_HOME` 覆盖。任务日志可能包含项目内容，请将状态目录保存在自己的 Linux 用户目录。

| 配置项 | 行为 |
| --- | --- |
| `runner` | 默认 `auto`。有 systemd 用户总线时用用户服务和 cgroup，否则用 Linux 后台进程。也可显式指定 `systemd` 或 `process`。 |
| `codex.command`、`pi.command`、`deepseek.command` | 现有 CLI 的命令名或路径。`deepseek.command` 默认跟随 `pi.command`。 |
| `codex.home`、`codex.sqlite_home` | 可选的 Codex 配置和状态目录。 |
| `codex.wsl_host_proxy_port` | 可选的 Windows 宿主 HTTP 代理端口。仅适用于可从 WSL 默认网关访问的代理。 |
| `codex.model`、`pi.model`、`deepseek.model` | 指定模型。Codex 和 Pi 缺省时沿用各自的配置。 |
| `pass_environment` | 额外传给后台 Worker 的环境变量名数组。常见模型 API key、代理和 CA 变量会自动传入。 |
| `environment_file` | 可选的私有环境变量文件，权限需为 `600`。进程模式支持单行 `KEY=value` 和成对引号，无反斜杠转义。systemd 模式可使用完整的 `EnvironmentFile` 语法。 |
| `max_parallel` | 未启用额度门禁时的并发上限，默认 4。 |
| `quota_gate` | 设为 `true` 时，在每次派发前查 Codex 订阅额度。达到阈值或查询失败会拦截派发，并根据剩余额度调整并发。新安装默认关闭。带有 `quota_command` 的旧配置继续默认开启。 |
| `quota_block_percent`、`quota_max_parallel` | 启用额度门禁时生效，默认分别为 95 和 4。随时可用 `agent-delegate quota` 查询当前额度。 |

两种后台模式都可停止一般的子进程，包括另起会话的子进程。systemd 通过 cgroup 管理任务。进程模式通过监督进程回收后代，要求 Linux pidfd 支持。需要在外部发出强制终止信号时，优先使用 `agent-delegate stop`。

排错时先运行 `doctor`，再用 `status` 找到本轮日志。Agent 的 JSONL 输出为 `agent.jsonl`，标准错误为同目录下的 `stderr.log`。进程监督异常时再查看 `runner.log`。

## 测试

```bash
python3 smoke_test.py process
python3 smoke_test.py systemd  # 需要正在运行的 systemd 用户总线
```

测试使用本地模拟 Agent 和额度响应，覆盖 worktree 隔离、同会话续跑、改动范围检查、实时和回放通知、进程树终止以及额度门禁。

安装 Pi 后可运行 `python3 test_pi.py ~/.local/bin/agent-delegate`，用本地模型接口验证实际 Pi CLI 和 DeepSeek 入口的派发与续跑。
