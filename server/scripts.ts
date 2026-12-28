import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const KILL_TAGGED = `tag="$1"
self="$$"
for environ in /proc/[0-9]*/environ; do
  [ -r "$environ" ] || continue
  pid="\${environ#/proc/}"
  pid="\${pid%/environ}"
  [ "$pid" = "$self" ] && continue
  while IFS= read -r -d "" entry 2>/dev/null; do
    if [ "$entry" = "PASEO_CW_TAG=$tag" ]; then
      kill -KILL "$pid" 2>/dev/null
      break
    fi
  done < "$environ" 2>/dev/null
done
exit 0`;

const INNER_COMMAND = `cmd="$1"
setsid -w bash -c "$cmd"
exit $?`;

function heredoc(variable: string, delimiter: string, body: string): string {
  return `IFS= read -r -d '' ${variable} <<'${delimiter}' || true
${body}
${delimiter}`;
}

const CHECK_FAILURE = `progress_message() {
  local file="\${PASEO_CW_FAILURE_FILE-}"
  local line=""
  if [ -n "$file" ] && [ -s "$file" ]; then
    line="$(grep '^progress: ' "$file" 2>/dev/null | tail -n 1 || true)"
    if [ -n "$line" ]; then
      printf '%s' "\${line#progress: }"
      return 0
    fi
    if grep -q '^downloading: ' "$file" 2>/dev/null; then
      printf '%s' 'Downloading image...'
      return 0
    fi
  fi
  return 1
}
is_downloading_image() {
  local message=""
  message="$(progress_message)" || return 1
  case "$message" in
    "Downloading image"*|"Building image"*) return 0 ;;
  esac
  return 1
}
check_failure() {
  local file="\${PASEO_CW_FAILURE_FILE-}"
  if [ -n "$file" ] && [ -s "$file" ]; then
    local message=""
    if message="$(progress_message)"; then
      if [ "\${PASEO_CW_PROGRESS_REPORTED-}" != "$message" ]; then
        printf 'Container Workspaces: %s\n' "$message" >&2
        PASEO_CW_PROGRESS_REPORTED="$message"
      fi
      return 0
    fi
    printf 'Container Workspaces: container preparation failed:\n' >&2
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in
        "workspace: "*|"target: "*|"progress: "*|"downloading: "*|"unsafe: "*) ;;
        *) printf '%s\n' "$line" >&2 ;;
      esac
    done < "$file" || true
    printf '\n' >&2
    exit 125
  fi
}`

// A running container is not usable while its setup is unfinished, or once the plugin found that
// it must not be used.
const WAIT_FOR_CONTAINER = `usable() {
  local file="\${PASEO_CW_FAILURE_FILE-}"
  [ -n "$file" ] || return 0
  [ ! -e "\${file%.txt}.setup" ] || return 1
  ! grep -q '^unsafe: ' "$file" 2>/dev/null
}
wait_for_container() {
  local docker="$1"
  local container="$2"
  local limit="\${PASEO_CW_WAIT_SECONDS:-90}"
  case "$limit" in
    ''|*[!0-9]*) limit=90 ;;
  esac
  local download_limit="\${PASEO_CW_DOWNLOAD_WAIT_SECONDS:-1800}"
  case "$download_limit" in
    ''|*[!0-9]*) download_limit=1800 ;;
  esac
  local deadline=$((SECONDS + limit))
  local download_deadline=$((SECONDS + download_limit))
  local out=""
  local exists=0
  local start_tried=0
  while :; do
    exists=0
    out="$("$docker" container inspect --format '{{.State.Running}}' "$container" 2>&1)" && exists=1
    if [ "$exists" = "1" ] && [ "$out" = "true" ] && usable; then
      return 0
    fi
    check_failure
    if [ "$exists" = "1" ]; then
      if [ "$out" != "true" ] && [ "$start_tried" = "0" ]; then
        start_tried=1
        "$docker" start "$container" >/dev/null 2>&1 || true
      fi
    else
      case "$out" in
        *"No such container"*|*"no such container"*|*"No such object"*|*"no such object"*) ;;
        *) fail "cannot inspect container $container: $out" ;;
      esac
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      if is_downloading_image && [ "$SECONDS" -lt "$download_deadline" ]; then
        deadline=$((SECONDS + limit))
      elif is_downloading_image; then
        fail "the image for container $container is taking a long time to prepare; try again when it ends."
      elif [ "$exists" = "1" ]; then
        fail "container $container is not running yet; it is still being prepared. Try again in a moment."
      else
        fail "container $container does not exist; open a new terminal in the workspace to prepare it again."
      fi
    fi
    sleep 1
  done
}`;

const ADD_ENV = `add_env_flag() {
  local name="$1"
  case "$name" in
    ''|PASEO_CW_*) return 0 ;;
    [A-Za-z_]*) ;;
    *) return 0 ;;
  esac
  case "$name" in
    *[!A-Za-z0-9_]*) return 0 ;;
  esac
  if [ -n "\${!name+x}" ]; then
    CW_ARGS+=(-e "$name")
  fi
}
add_env_names() {
  local names="$1"
  local name=""
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    add_env_flag "$name"
  done <<PASEO_CW_ENV_NAMES_EOF
$names
PASEO_CW_ENV_NAMES_EOF
}
`;

const SIGNAL_TRAPS = `trap 'on_signal 143' TERM
trap 'on_signal 130' INT
trap 'on_signal 129' HUP`;

const FAIL_FUNCTION = `fail() {
  printf 'Container Workspaces: %s\\n' "$1" >&2
  exit 125
}`;

// Paseo closes a terminal as soon as its process ends, which would hide why it could not start.
const HOLD_ON_FAILURE = `hold_on_failure() {
  local code=$?
  trap - EXIT
  if [ "$code" = "125" ] && [ -t 0 ] && [ -t 2 ]; then
    printf '\\nPress Enter to close this terminal.\\n' >&2
    read -r _ || true
  fi
  exit "$code"
}
trap hold_on_failure EXIT`;

const ON_SIGNAL = `on_signal() {
  local code="$1"
  trap - TERM INT HUP
  cleanup_tagged
  if [ -n "$child" ]; then
    kill "$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
  fi
  exit "$code"
}`;

const KILL_TAGGED_FUNCTION = `cleanup_tagged() {
  "$docker" exec "$container" bash -c "$KILL_TAGGED_SCRIPT" bash "$tag" >/dev/null 2>&1 || true
}`;

export const ZSH_FINISHED_SNIPPET = `if [ -z "\${_PASEO_CW_ZSH_LOADED-}" ]; then
  typeset -g _PASEO_CW_ZSH_LOADED=1
  typeset -g _PASEO_CW_ZSH_ACTIVE=0
  function _paseo_cw_osc633() {
    printf '\\e]633;%s\\a' "$1"
  }
  function _paseo_cw_title() {
    if [ -n "\${PASEO_CW_TERMINAL_TITLE-}" ]; then
      printf '\\e]0;%s\\a' "$PASEO_CW_TERMINAL_TITLE"
    fi
  }
  function _paseo_cw_precmd() {
    local command_status=$?
    if [[ "\${_PASEO_CW_ZSH_ACTIVE-0}" == "1" ]]; then
      _paseo_cw_osc633 "D;\${command_status}"
      _PASEO_CW_ZSH_ACTIVE=0
    fi
    _paseo_cw_title
    _paseo_cw_osc633 "A"
  }
  function _paseo_cw_preexec() {
    _PASEO_CW_ZSH_ACTIVE=1
    _paseo_cw_osc633 "B"
    _paseo_cw_osc633 "C"
  }
  autoload -Uz add-zsh-hook
  add-zsh-hook precmd _paseo_cw_precmd
  add-zsh-hook preexec _paseo_cw_preexec
fi`;

export const BASH_FINISHED_SNIPPET = `if [ -z "\${_PASEO_CW_BASH_LOADED-}" ]; then
  _PASEO_CW_BASH_LOADED=1
  _PASEO_CW_BASH_RAN=0
  _PASEO_CW_BASH_IN_PROMPT=0
  _PASEO_CW_BASH_OLD_PROMPT_COMMAND="\${PROMPT_COMMAND-}"
  _paseo_cw_debug() {
    if [ "$_PASEO_CW_BASH_IN_PROMPT" = "1" ]; then return 0; fi
    case "$BASH_COMMAND" in
      _paseo_cw_prompt*) return 0 ;;
    esac
    _PASEO_CW_BASH_RAN=1
    return 0
  }
  _paseo_cw_prompt() {
    local status=$?
    _PASEO_CW_BASH_IN_PROMPT=1
    if [ "$_PASEO_CW_BASH_RAN" = "1" ]; then
      printf '\\e]633;D;%s\\a' "$status"
      _PASEO_CW_BASH_RAN=0
    fi
    printf '\\e]633;A\\a'
    if [ -n "$_PASEO_CW_BASH_OLD_PROMPT_COMMAND" ]; then
      eval "$_PASEO_CW_BASH_OLD_PROMPT_COMMAND"
    fi
    if [ -n "\${PASEO_CW_TERMINAL_TITLE-}" ]; then
      printf '\\e]0;%s\\a' "$PASEO_CW_TERMINAL_TITLE"
    fi
    _PASEO_CW_BASH_IN_PROMPT=0
  }
  PROMPT_COMMAND="_paseo_cw_prompt"
  trap '_paseo_cw_debug' DEBUG
fi`;

export const AGENT_SHELL_SCRIPT = `#!/bin/bash
${FAIL_FUNCTION}
${CHECK_FAILURE}
${WAIT_FOR_CONTAINER}
${ADD_ENV}
${heredoc("KILL_TAGGED_SCRIPT", "PASEO_CW_KILL_TAGGED", KILL_TAGGED)}
${heredoc("INNER", "PASEO_CW_INNER_COMMAND", INNER_COMMAND)}

orig=("$@")
saw_c=0
script=""
while [ $# -gt 0 ]; do
  case "$1" in
    --login|-l)
      shift
      ;;
    -lc|-cl)
      saw_c=1
      shift
      ;;
    -c)
      saw_c=1
      shift
      ;;
    -*)
      fail "unsupported shell flag: $1"
      ;;
    *)
      if [ "$saw_c" != "1" ] || [ -n "$script" ]; then
        fail "unsupported shell invocation"
      fi
      script="$1"
      shift
      ;;
  esac
done
if [ "$saw_c" != "1" ] || [ -z "$script" ]; then
  fail "unsupported shell invocation: missing -c"
fi

harness="\${PASEO_CW_HARNESS-}"
host_path=0
if [ "$harness" = "claude" ]; then
  if [ "$script" = "env" ]; then
    host_path=1
  else
    leading="$script"
    while [[ "$leading" == [[:space:]]* ]]; do
      leading="\${leading#?}"
    done
    if [[ "$leading" == "\\builtin echo '--- claude-code-snapshot-started ---'"* ]]; then
      host_path=1
    fi
  fi
fi
if [ "$host_path" = "1" ]; then
  exec /bin/bash "\${orig[@]}"
fi

docker="\${PASEO_CW_DOCKER-}"
container="\${PASEO_CW_CONTAINER-}"
if [ -z "$docker" ] || [ -z "$container" ]; then
  fail "the agent shell is not configured for a container workspace; refusing to run on the host."
fi
command -v "$docker" >/dev/null 2>&1 || fail "Docker CLI not found at $docker."
wait_for_container "$docker" "$container"

cwd="$(pwd -P)"
workspace="\${PASEO_CW_WORKSPACE-}"
tag="paseo-cw-agent-$workspace-$$-$(date +%s)-$RANDOM"
child=""
${KILL_TAGGED_FUNCTION}
${ON_SIGNAL}
${SIGNAL_TRAPS}

CW_ARGS=(exec -i -w "$cwd" -e "PASEO_CW_TAG=$tag")
add_env_names "\${PASEO_CW_ENV_NAMES-}"
CW_ARGS+=("$container" bash -c "$INNER" bash "$script")

"$docker" "\${CW_ARGS[@]}" <&0 &
child=$!
wait "$child"
status=$?
child=""
trap - TERM INT HUP

cwd_file=""
cwd_pattern='pwd[[:space:]]+-P[[:space:]]+>[|][[:space:]]+(/tmp/claude-[A-Za-z0-9._-]+-cwd)[[:space:]]*$'
if [[ "$script" =~ $cwd_pattern ]]; then
  cwd_file="\${BASH_REMATCH[1]}"
fi
if [ -n "$cwd_file" ]; then
  tmp_host="\${cwd_file}.cw.$$"
  if "$docker" exec "$container" cat "$cwd_file" > "$tmp_host" 2>/dev/null; then
    mv "$tmp_host" "$cwd_file"
  else
    rm -f "$tmp_host"
  fi
fi
exit "$status"`;

export const COMMAND_SCRIPT = `#!/bin/bash
${FAIL_FUNCTION}
${CHECK_FAILURE}
${WAIT_FOR_CONTAINER}
${ADD_ENV}
${heredoc("KILL_TAGGED_SCRIPT", "PASEO_CW_KILL_TAGGED", KILL_TAGGED)}
${heredoc("INNER", "PASEO_CW_INNER_COMMAND", INNER_COMMAND)}

docker="\${1-}"
container="\${2-}"
workspace="\${3-}"
cwd="\${4-}"
env_count="\${5-}"
if [ -z "$docker" ] || [ -z "$container" ] || [ -z "$workspace" ] || [ -z "$cwd" ] || [ -z "$env_count" ]; then
  fail "invalid command wrapper arguments"
fi
case "$env_count" in
  *[!0-9]*) fail "invalid environment count" ;;
esac
shift 5
CW_ARGS=(exec -i -w "$cwd")
i=0
while [ "$i" -lt "$env_count" ]; do
  if [ $# -eq 0 ]; then
    fail "missing environment name"
  fi
  add_env_flag "$1"
  shift
  i=$((i + 1))
done
if [ $# -ne 3 ] || [ "$1" != "bash" ] || [ "$2" != "-c" ]; then
  fail "unsupported command invocation; expected bash -c <command>"
fi
cmd="$3"
command -v "$docker" >/dev/null 2>&1 || fail "Docker CLI not found at $docker."
wait_for_container "$docker" "$container"

tag="paseo-cw-command-$workspace-$$-$(date +%s)-$RANDOM"
child=""
${KILL_TAGGED_FUNCTION}
${ON_SIGNAL}
${SIGNAL_TRAPS}

CW_ARGS+=(-e "PASEO_CW_TAG=$tag")
CW_ARGS+=("$container" bash -c "$INNER" bash "$cmd")

"$docker" "\${CW_ARGS[@]}" <&0 &
child=$!
wait "$child"
status=$?
child=""
trap - TERM INT HUP
exit "$status"`;

const TERMINAL_SELECTOR = `snippet_zsh="$1"
snippet_bash="$2"
prefer="$3"
if [ -n "\${PASEO_CW_TERMINAL_TITLE-}" ]; then
  printf '\\e]0;%s\\a' "$PASEO_CW_TERMINAL_TITLE"
fi
home_path="\${HOME:-/var/tmp}"
state_dir="$home_path/.paseo-cw"
mkdir -p "$state_dir" || {
  printf 'Container Workspaces: cannot create %s in the container\\n' "$state_dir" >&2
  exit 125
}
if [ "$prefer" = "zsh" ] || { [ "$prefer" != "bash" ] && command -v zsh >/dev/null 2>&1; }; then
  if ! command -v zsh >/dev/null 2>&1; then
    printf 'Container Workspaces: zsh is not installed in the container\\n' >&2
    exit 125
  fi
  zdot="$state_dir/zdotdir"
  mkdir -p "$zdot" || exit 125
  printf '%s\\n' 'if [ -f "$HOME/.zshenv" ]; then . "$HOME/.zshenv"; fi' > "$zdot/.zshenv"
  printf '%s\\n' 'if [ -f "$HOME/.zprofile" ]; then . "$HOME/.zprofile"; fi' > "$zdot/.zprofile"
  {
    printf '%s\\n' 'if [ -f "$HOME/.paseo-cw/path" ]; then . "$HOME/.paseo-cw/path"; fi'
    printf '%s\\n' 'if [ -f "$HOME/.zshrc" ]; then . "$HOME/.zshrc"; fi'
    printf '%s\\n' "$snippet_zsh"
  } > "$zdot/.zshrc"
  printf '%s\\n' 'if [ -f "$HOME/.zlogin" ]; then . "$HOME/.zlogin"; fi' > "$zdot/.zlogin"
  export ZDOTDIR="$zdot"
  exec zsh -i
elif command -v bash >/dev/null 2>&1; then
  rc="$state_dir/bashrc"
  {
    printf '%s\\n' 'if [ -f "$HOME/.paseo-cw/path" ]; then . "$HOME/.paseo-cw/path"; fi'
    printf '%s\\n' 'if [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi'
    printf '%s\\n' "$snippet_bash"
  } > "$rc"
  exec bash --rcfile "$rc" -i
else
  printf 'Container Workspaces: neither zsh nor bash is installed in the container\\n' >&2
  exit 125
fi`;

export const TERMINAL_SCRIPT = `#!/bin/bash
${FAIL_FUNCTION}
${HOLD_ON_FAILURE}
${CHECK_FAILURE}
${WAIT_FOR_CONTAINER}
${ADD_ENV}
${heredoc("KILL_TAGGED_SCRIPT", "PASEO_CW_KILL_TAGGED", KILL_TAGGED)}

docker="\${1-}"
container="\${2-}"
workspace="\${3-}"
cwd="\${4-}"
env_count="\${5-}"
if [ -z "$docker" ] || [ -z "$container" ] || [ -z "$workspace" ] || [ -z "$cwd" ] || [ -z "$env_count" ]; then
  fail "invalid terminal wrapper arguments"
fi
case "$env_count" in
  *[!0-9]*) fail "invalid environment count" ;;
esac
shift 5
CW_ARGS=(exec -i -t -w "$cwd")
i=0
while [ "$i" -lt "$env_count" ]; do
  if [ $# -eq 0 ]; then
    fail "missing environment name"
  fi
  add_env_flag "$1"
  shift
  i=$((i + 1))
done
title="\${PASEO_CW_TERMINAL_TITLE-}"
if [ -n "$title" ]; then
  printf '\\e]0;%s\\a' "$title"
fi
command -v "$docker" >/dev/null 2>&1 || fail "Docker CLI not found at $docker."
wait_for_container "$docker" "$container"
trap - EXIT

tag="paseo-cw-terminal-$workspace-$$-$(date +%s)-$RANDOM"
child=""
${KILL_TAGGED_FUNCTION}
${ON_SIGNAL}
${SIGNAL_TRAPS}

${heredoc("ZSH_SNIPPET", "PASEO_CW_ZSH_SNIPPET", ZSH_FINISHED_SNIPPET)}
${heredoc("BASH_SNIPPET", "PASEO_CW_BASH_SNIPPET", BASH_FINISHED_SNIPPET)}
${heredoc("SELECTOR", "PASEO_CW_TERMINAL_SELECTOR", TERMINAL_SELECTOR)}

CW_ARGS+=(-e "PASEO_CW_TAG=$tag")
if [ -n "$title" ]; then
  CW_ARGS+=(-e "PASEO_CW_TERMINAL_TITLE=$title")
fi
if [ -n "\${TERM-}" ]; then
  CW_ARGS+=(-e "TERM")
fi
CW_ARGS+=("$container" sh -c "$SELECTOR" sh "$ZSH_SNIPPET" "$BASH_SNIPPET" "\${PASEO_CW_TERMINAL_SHELL-}")

"$docker" "\${CW_ARGS[@]}" <&0 &
child=$!
wait "$child"
status=$?
child=""
trap - TERM INT HUP
cleanup_tagged
exit "$status"`;

export const LAUNCH_SCRIPTS = {
  bash: AGENT_SHELL_SCRIPT,
  terminal: TERMINAL_SCRIPT,
  command: COMMAND_SCRIPT,
} as const;

export interface LaunchScriptPaths {
  bash: string;
  terminal: string;
  command: string;
}

export function writeLaunchScriptsSync(dataDir: string): LaunchScriptPaths {
  const binDir = join(dataDir, "bin");
  mkdirSync(binDir, { recursive: true });
  const paths: LaunchScriptPaths = {
    bash: join(binDir, "bash"),
    terminal: join(binDir, "terminal"),
    command: join(binDir, "command"),
  };
  for (const [name, file] of [
    ["bash", paths.bash],
    ["terminal", paths.terminal],
    ["command", paths.command],
  ] as const) {
    // Renamed into place: bash reads a script while it runs it, so an open one must not change.
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, LAUNCH_SCRIPTS[name], { mode: 0o755 });
      chmodSync(temporary, 0o755);
      renameSync(temporary, file);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  }
  return paths;
}
