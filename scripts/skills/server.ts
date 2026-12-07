// Starts the MCP server a written host config describes, the way the host would, and lists its
// tools over stdio. The `exposed` grader uses it for Claude Code (.mcp.json) and Codex
// (.codex/config.toml) alike, so a config passes only when its command, arguments and environment
// actually start this checkout's openapi-mcp.
//
// `npx` resolves to a shim first in PATH that runs this checkout's CLI for
// `@kaisers-io/openapi-mcp@<this version>`. The runner's shim hands every other package to the real
// npx, for the agent; the graders' shim refuses it, so a config that starts another package or
// another version exposes nothing, and no grader run reaches the registry. POSIX only, like the
// runner: the shim is a shell script.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { parse as parseToml } from 'smol-toml';

// The server's own tools, which every config exposes besides the operations
const OWN_TOOLS = new Set([
  'openapi_mcp_status',
  'execute_code',
  'search_operations',
  'describe_operation',
  'call_operation',
]);
const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 5000;

export interface ServerEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
}

// `npx -y @kaisers-io/openapi-mcp@<version> ...` runs `cli` with Node. A package spec is refused
// without running anything when it only looks like openapi-mcp (`@kaisers-io/openapi-mcp@` and
// anything but X.Y.Z or `latest` after it), or when it names a path, a URL, a git repository or
// an npm alias. The specs checked are the value of each `-p`/`--package` and the first argument
// that is not an option. Anything else goes to `realNpx`, or fails when there is none. When
// OPENAPI_MCP_EVAL_NPX_LOG names a file, each call adds a line to it: `ran`, `refused` or `passed`
// (to `realNpx`), the working directory and the arguments (npx-calls.ts reads it). With `realNpm`,
// an `npm` beside it records `npm`, the working directory and the arguments the same way, then
// runs the real npm, so a registry lookup such as `npm view` is observed too. The shims work only
// while they come first in PATH: a login shell that resets PATH reaches the real ones, and nothing
// is recorded.
// The ZDOTDIR of an eval run, inside the shim directory (writeShim)
export const LOGIN_DIR = 'zdotdir';

export const writeShim = async (
  dir: string,
  options: { cli: string; version: string; realNpx?: string; realNpm?: string },
): Promise<void> => {
  const shim = join(dir, 'npx');
  const fallback =
    options.realNpx === undefined
      ? 'echo "npx: only this checkout\'s openapi-mcp can start here" >&2; exit 127'
      : `exec "${options.realNpx}" "$@"`;
  await writeFile(
    shim,
    [
      '#!/bin/sh',
      'all="$*"',
      // Status, physical working directory and arguments, tab-separated
      'log() {',
      '  [ -z "$OPENAPI_MCP_EVAL_NPX_LOG" ] && return',
      String.raw`  status=$1; shift; printf '%s\t%s\t%s\n' "$status" "$(pwd -P)" "$*" >> "$OPENAPI_MCP_EVAL_NPX_LOG"`,
      '}',
      'refuse() { log refused "$all"; echo "npx: refused package spec $1" >&2; exit 126; }',
      'check() {',
      '  case "$1" in',
      `    @kaisers-io/openapi-mcp@${options.version}) ;;`,
      '    @kaisers-io/openapi-mcp@*)',
      String.raw`      echo "$1" | grep -Eqx '@kaisers-io/openapi-mcp@([0-9]+\.[0-9]+\.[0-9]+|latest)' ||`,
      '        refuse "$1" ;;',
      '    *:* | .* | /*) refuse "$1" ;;',
      '  esac',
      '}',
      'value=',
      'for arg in "$@"; do',
      '  if [ -n "$value" ]; then value=; check "$arg"; continue; fi',
      '  case "$arg" in',
      '    -p | --package) value=1; continue ;;',
      `    --package=*) check "$(echo "$arg" | sed 's/^--package=//')"; continue ;;`,
      '    -*) continue ;;',
      `    @kaisers-io/openapi-mcp@${options.version})`,
      '      log ran "$@"',
      '      while [ "$1" != "$arg" ]; do shift; done; shift',
      `      exec "${process.execPath}" "${options.cli}" "$@" ;;`,
      '  esac',
      '  check "$arg"',
      '  break',
      'done',
      'log passed "$@"',
      fallback,
      '',
    ].join('\n'),
  );
  await chmod(shim, 0o755);
  // A zsh login shell (`zsh -lc`, as Codex runs commands) reads /etc/zprofile, whose macOS
  // path_helper moves this directory behind the system ones. With ZDOTDIR set to `LOGIN_DIR`,
  // zsh reads these files instead of the user's own, after /etc/zshenv and /etc/zprofile, so the
  // shims come first again and the user's shell config stays out of the run.
  const login = join(dir, LOGIN_DIR);
  await mkdir(login, { recursive: true });
  const path = `export PATH="${dir}:$PATH"\n`;
  await Promise.all(['.zshenv', '.zprofile'].map((name) => writeFile(join(login, name), path)));
  if (options.realNpm !== undefined) {
    const npm = join(dir, 'npm');
    await writeFile(
      npm,
      [
        '#!/bin/sh',
        '[ -z "$OPENAPI_MCP_EVAL_NPX_LOG" ] ||',
        String.raw`  printf 'npm\t%s\t%s\n' "$(pwd -P)" "$*" >> "$OPENAPI_MCP_EVAL_NPX_LOG"`,
        `exec "${options.realNpm}" "$@"`,
        '',
      ].join('\n'),
    );
    await chmod(npm, 0o755);
  }
};

// What keeps a Claude Code eval run independent of the developer's own setup and of earlier runs.
// `--setting-sources project,local` leaves out the user's plugins, hooks, MCP servers, rules and
// globally installed skills; auto memory still loads without the variable below, and fresh temp
// projects outside git can share one memory namespace, so notes from one run could reach the
// next. https://code.claude.com/docs/en/memory
// `--strict-mcp-config` without `--mcp-config` starts no MCP server at all, also none from the
// project's .mcp.json: Claude Code would otherwise start a scenario's server itself (measured: two
// `serve` calls through the shim per run), and the npx graders would count that as the agent's.
// No scenario needs the host to run its project's server.
export const CLAUDE_ISOLATION = {
  args: ['--setting-sources', 'project,local', '--strict-mcp-config'],
  env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
} as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

const stringRecord = (value: unknown): Record<string, string> =>
  isRecord(value)
    ? Object.fromEntries(
        Object.entries(value).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
    : {};

// The first server of a written config, with the environment the host gives it. Claude Code passes
// its own environment and expands `${VAR}` in `env`; Codex passes only the variables `env_vars`
// names, plus its `env` table.
export const entryOf = (
  file: string,
  text: string,
  runEnv: Record<string, string>,
): ServerEntry | undefined => {
  if (file.endsWith('.toml')) {
    const config = parseToml(text) as Record<string, unknown>;
    const servers = isRecord(config['mcp_servers']) ? Object.values(config['mcp_servers']) : [];
    const server = servers.find((candidate) => isRecord(candidate));
    if (server === undefined || typeof server['command'] !== 'string') {
      return undefined;
    }
    const passed = strings(server['env_vars']).filter((name) => runEnv[name] !== undefined);
    return {
      command: server['command'],
      args: strings(server['args']),
      env: {
        ...Object.fromEntries(passed.map((name) => [name, runEnv[name] ?? ''])),
        ...stringRecord(server['env']),
      },
    };
  }
  const config = JSON.parse(text) as Record<string, unknown>;
  const servers = isRecord(config['mcpServers']) ? Object.values(config['mcpServers']) : [];
  const server = servers.find((candidate) => isRecord(candidate));
  if (server === undefined || typeof server['command'] !== 'string') {
    return undefined;
  }
  const expanded = Object.entries(stringRecord(server['env'])).map(([name, value]) => [
    name,
    value.replaceAll(
      /\$\{(?<variable>\w+)\}/gu,
      (_match, variable: string) => runEnv[variable] ?? '',
    ),
  ]);
  return {
    command: server['command'],
    args: strings(server['args']),
    env: { ...runEnv, ...Object.fromEntries(expanded) },
  };
};

const request = (id: number, method: string, params: Record<string, unknown> = {}): string =>
  `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;

// Kills the server and everything it started: a wrapper's child can keep stdout open after the
// wrapper itself is gone. The server runs in a process group of its own (`detached`), so the group
// receives the signal.
const killGroup = (pid: number | undefined, signal: NodeJS.Signals): void => {
  if (pid === undefined) {
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is gone already
  }
};

// The operation tools the server lists after an MCP initialize over stdio, sorted. `timeoutMs`
// bounds the whole exchange; `stopMs` bounds the wait for a clean exit after SIGTERM, after which
// the group is killed. Neither a server that ignores SIGTERM nor a child that keeps the pipe open
// can hold the graders past these deadlines.
export const listTools = async (
  entry: ServerEntry,
  options: { cwd: string; home: string; shimDir: string; timeoutMs?: number; stopMs?: number },
): Promise<string[]> => {
  const child = spawn(entry.command, entry.args, {
    cwd: options.cwd,
    env: {
      PATH: `${options.shimDir}:${process.env['PATH'] ?? ''}`,
      HOME: options.home,
      ...entry.env,
    },
    stdio: ['pipe', 'pipe', 'ignore'],
    detached: true,
  });
  // A command that cannot start ends stdout at once, which the loop below reports
  child.on('error', () => {
    // Reported through the closed stdout
  });
  // A server that exits or closes stdin before it reads the requests makes the writes fail with
  // EPIPE; that, too, is reported through the closed stdout
  child.stdin.on('error', () => {
    // Reported through the closed stdout
  });
  const exited = (async (): Promise<void> => {
    try {
      await once(child, 'exit');
    } catch {
      // The command did not start; nothing to wait for
    }
  })();
  const lines = createInterface({ input: child.stdout });
  // Closing the interface ends the read loop below; killing the group alone would not, while a
  // child the kill missed still held the pipe
  const timer = setTimeout(() => {
    killGroup(child.pid, 'SIGKILL');
    lines.close();
  }, options.timeoutMs ?? START_TIMEOUT_MS);
  try {
    child.stdin.write(
      request(1, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'openapi-mcp-skill-evals', version: '1' },
      }),
    );
    for await (const line of lines) {
      const message = JSON.parse(line) as { id?: number; result?: { tools?: { name: string }[] } };
      if (message.id === 1) {
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
        );
        child.stdin.write(request(2, 'tools/list'));
      } else if (message.id === 2) {
        return (message.result?.tools ?? [])
          .map((tool) => tool.name)
          .filter((name) => !OWN_TOOLS.has(name))
          .toSorted();
      }
    }
    throw new Error('the server exited before it listed its tools');
  } finally {
    clearTimeout(timer);
    killGroup(child.pid, 'SIGTERM');
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      await Promise.race([
        exited,
        delay(options.stopMs ?? STOP_TIMEOUT_MS, undefined, { ref: false }),
      ]);
    }
    killGroup(child.pid, 'SIGKILL');
    lines.close();
    child.stdout.destroy();
  }
};
