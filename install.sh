#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() { printf 'agent-delegate install: %s\n' "$*" >&2; exit 1; }

codex_version=0.172.0
pi_version=1.6.0
node_version=v24.22.3
agents=none
install_deps=false

while (($#)); do
    case "$1" in
        --agents)
            (($# >= 2)) || fail '--agents requires none, codex, pi or both.'
            agents=$2
            shift 2
            ;;
        --install-deps)
            install_deps=true
            shift
            ;;
        -h|--help)
            printf '%s\n' 'Usage: bash install.sh [--agents none|codex|pi|both] [--install-deps]'
            exit
            ;;
        *) fail "Unknown option: $1" ;;
    esac
done
case "$agents" in
    none|codex|pi|both) ;;
    *) fail '--agents must be none, codex, pi or both.' ;;
esac
[[ $(uname -s) == Linux ]] || fail 'Run this installer inside WSL or Linux.'

source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
data_dir="${XDG_DATA_HOME:-$HOME/.local/share}/agent-delegate"
bin_dir="${XDG_BIN_HOME:-$HOME/.local/bin}"
entry="$bin_dir/agent-delegate"
packages=()
if [[ $agents == codex || $agents == both ]]; then
    packages+=("@openai/codex@$codex_version")
fi
if [[ $agents == pi || $agents == both ]]; then
    packages+=("@earendil-works/pi-coding-agent@$pi_version")
fi

admin() {
    if ((EUID == 0)); then
        "$@"
    else
        command -v sudo >/dev/null || fail 'Install missing system packages using an administrator account.'
        sudo "$@"
    fi
}

if $install_deps; then
    if command -v apt-get >/dev/null; then
        admin apt-get update
        admin apt-get install -y python3 git coreutils util-linux ca-certificates curl tar xz-utils
    elif command -v dnf >/dev/null; then
        admin dnf install -y python3 git coreutils util-linux ca-certificates curl tar xz
    elif command -v zypper >/dev/null; then
        admin zypper --non-interactive install python3 git coreutils util-linux ca-certificates curl tar xz
    else
        fail 'Install Python 3.9+, Git 2.31+, coreutils and flock with your package manager.'
    fi
fi

for dependency in python3 git sha256sum flock readlink; do
    command -v "$dependency" >/dev/null || fail "Missing $dependency. On Ubuntu, Debian, Fedora or openSUSE rerun with --install-deps."
done
python3 -c 'import sys; sys.exit(sys.version_info < (3, 9))' || fail 'Python 3.9 or newer is required.'
git version | python3 -c 'import re,sys; v=re.search(r"(\d+)\.(\d+)",sys.stdin.read()); sys.exit(not v or tuple(map(int,v.groups())) < (2,31))' \
    || fail 'Git 2.31 or newer is required.'

mkdir -p -- "$data_dir/releases" "$bin_dir"
data_dir=$(realpath -- "$data_dir")
exec 9>"$data_dir/.install.lock"
flock 9
if [[ -e $entry || -L $entry ]]; then
    old_entry=$(readlink -f -- "$entry") || fail "Cannot resolve $entry."
    case "$old_entry" in
        "$data_dir"/delegate.py|"$data_dir"/releases/*/agent-delegate)
            [[ -L $entry ]] || fail "Expected a symlink at $entry."
            ;;
        *) fail "$entry already belongs to another installation. Choose XDG_BIN_HOME or move the existing entry." ;;
    esac
fi

file_list=(agent-delegate delegate.py adapters.py quota.py runner.py install.sh)
build_id=$(cd "$source_dir" && sha256sum -- "${file_list[@]}" && printf '%s\n' "$agents")
build_id=$(printf '%s' "$build_id" | sha256sum | cut -d ' ' -f 1)
release="$data_dir/releases/$build_id"
stage=
link_stage=
cleanup() {
    if [[ -n $stage ]]; then rm -rf -- "$stage"; fi
    if [[ -n $link_stage ]]; then rm -rf -- "$link_stage"; fi
}
trap cleanup EXIT

install_node() {
    local architecture archive dist checksum
    case $(uname -m) in
        x86_64) architecture=x64 ;;
        aarch64|arm64) architecture=arm64 ;;
        *) fail 'Bundled Node.js requires x64 or ARM64. Install Node.js and npm independently.' ;;
    esac
    for dependency in curl xz tar; do
        command -v "$dependency" >/dev/null || fail "Missing $dependency. Install it or use --install-deps."
    done
    archive="node-$node_version-linux-$architecture.tar.xz"
    dist="https://nodejs.org/dist/$node_version"
    printf 'Installing Node.js %s into the deployment.\n' "$node_version"
    curl -fsSL --retry 2 --connect-timeout 15 "$dist/SHASUMS256.txt" -o "$stage/SHASUMS256.txt"
    curl -fsSL --retry 2 --connect-timeout 15 "$dist/$archive" -o "$stage/$archive"
    checksum=$(awk -v file="$archive" '$2 == file {print}' "$stage/SHASUMS256.txt")
    [[ -n $checksum ]] || fail "Missing checksum for $archive."
    (cd "$stage" && printf '%s\n' "$checksum" | sha256sum --check --strict -)
    mkdir "$stage/node"
    tar -xJf "$stage/$archive" -C "$stage/node" --strip-components=1
    rm -- "$stage/$archive" "$stage/SHASUMS256.txt"
    export PATH="$stage/node/bin:$PATH"
    node --version >/dev/null || fail 'Bundled Node.js cannot run here. Install a supported Node.js and npm.'
}

node_is_ready() {
    command -v npm >/dev/null && command -v node >/dev/null \
        && node -e 'const [major,minor]=process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 19) ? 0 : 1)'
}

if [[ ! -f $release/agent-delegate ]]; then
    stage=$(mktemp -d "$data_dir/releases/.staging.XXXXXXXX")
    for file in "${file_list[@]}"; do
        install -m 644 -- "$source_dir/$file" "$stage/$file"
    done
    chmod 755 "$stage/agent-delegate"

    if ((${#packages[@]})); then
        node_is_ready || install_node
        npm install --prefix "$stage/agents" --no-audit --no-fund --save-exact "${packages[@]}"
        if [[ $agents == codex || $agents == both ]]; then
            "$stage/agents/node_modules/.bin/codex" --version
        fi
        if [[ $agents == pi || $agents == both ]]; then
            "$stage/agents/node_modules/.bin/pi" --version
        fi
    fi
    "$stage/agent-delegate" doctor >/dev/null
    mv -T -- "$stage" "$release"
    stage=
fi

link_stage=$(mktemp -d "$bin_dir/.agent-delegate.XXXXXXXX")
ln -s -- "$release/agent-delegate" "$link_stage/agent-delegate"
mv -Tf -- "$link_stage/agent-delegate" "$entry"
printf 'Installed %s\n' "$entry"
"$entry" doctor
printf 'Use %q doctor, or put %q on PATH.\n' "$entry" "$bin_dir"
