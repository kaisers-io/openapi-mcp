import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SUBPROCESS_WAIT_MS } from './subprocess-budget.ts';

// What the subprocess suites spawn: the CLI's TypeScript source, run by Node's
// type stripping (src/index.ts runs the CLI when it is the main module). Not
// bin/openapi-mcp.mjs: the stub prefers dist/ whenever a build exists, and the
// suites would then test a possibly stale bundle instead of the sources under
// review, and report no coverage for them (issue
// kaisers-io/openapi-mcp-archive#86). The stub and the packed bundle are
// exercised by scripts/smoke-cli.sh, which runs the globally installed tarball
// in CI.
export const CLI_ENTRY = fileURLToPath(new URL('../src/index.ts', import.meta.url));

// The specs and other inputs the subprocess suites start the CLI with.
export const FIXTURES_DIR = fileURLToPath(new URL('fixtures/', import.meta.url));

// Above serve's own forced-shutdown bound (SHUTDOWN_FORCE_MS, 5 s), so a child
// that shuts down as designed always gets to finish.
const STOP_GRACE_MS = 10_000;

// Stops a CLI child the way a user or host would: SIGTERM first, so it runs
// its graceful shutdown and exits normally. A normal exit is also what makes
// Node write the child's NODE_V8_COVERAGE file; a SIGKILLed child writes
// nothing. SIGKILL remains the fallback for a child that does not exit, and the
// promise settles only once the process is gone, so callers can safely remove
// the child's temp HOME afterwards.
//
// A child that was already signalled (a test that ends with `child.kill()`) is
// only waited for. It is shutting down, and serve removes its signal handlers
// once shutdown starts, so a second SIGTERM takes the default action and kills
// it, often while Node writes the coverage file: that file is then empty, and
// the coverage run fails on it, or missing, and the run loses the child's lines.
export const stopChild = async (proc: ChildProcess): Promise<void> => {
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return;
  }
  const exited = once(proc, 'exit');
  if (!proc.killed) {
    proc.kill('SIGTERM');
  }
  const fallback = setTimeout(() => {
    proc.kill('SIGKILL');
  }, STOP_GRACE_MS);
  await exited;
  clearTimeout(fallback);
};

// A port the OS has just assigned on `host` and released, for `serve --http
// --port`: the CLI needs the number up front (its Host allowlist names it). A
// fixed port collides with any other run on the same machine, a parallel
// worktree or a second CI job. The port is not reserved, so start servers on
// it with startOnFreePort.
export const freePort = async (host = '127.0.0.1'): Promise<number> => {
  const server = createServer();
  server.listen(0, host);
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
};

const START_ATTEMPTS = 3;
const READY_POLL_MS = 50;

// Starts a server child on a fresh port and resolves once `ready(port)` is
// true. `ready` must be a check only this child can pass, such as a request
// with a credential made for this run: another process may bind the port
// between freePort and the child, and its answer must not count. A child that
// exits with EADDRINUSE lost that race and is started again on a new port; any
// other exit, or no readiness in time, fails with the child's stderr. The
// deadline holds even when a probe gets no answer: `ready` must pass `signal`
// to its request, and a failed attempt's child is stopped before anything
// else happens.
export const startOnFreePort = async <Child extends ChildProcess>(
  start: (port: number) => Child | Promise<Child>,
  ready: (port: number, signal: AbortSignal) => Promise<boolean>,
  host = '127.0.0.1',
): Promise<{ child: Child; port: number }> => {
  for (let attempt = 1; ; attempt += 1) {
    const port = await freePort(host);
    const child = await start(port);
    const stderr: Buffer[] = [];
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr.push(chunk);
    });
    const probes = new AbortController();
    const exited = (async () => {
      await once(child, 'exit');
      return 'exited' as const;
    })();
    // Independent of the probes: one that never gets an answer cannot hold it.
    // Aborting the probes also cancels this timer once the race is decided.
    const timedOut = (async () => {
      try {
        await sleep(SUBPROCESS_WAIT_MS, undefined, { signal: probes.signal });
      } catch {
        // Cancelled: the race was decided elsewhere
      }
      return 'not ready' as const;
    })();
    const polled = (async () => {
      while (!probes.signal.aborted && child.exitCode === null && child.signalCode === null) {
        try {
          if (await ready(port, probes.signal)) {
            return 'ready' as const;
          }
        } catch {
          // Nothing listens yet, or the probe was aborted
        }
        await sleep(READY_POLL_MS);
      }
      return 'not ready' as const;
    })();
    const outcome = await Promise.race([exited, polled, timedOut]);
    probes.abort();
    if (outcome === 'ready') {
      return { child, port };
    }
    await stopChild(child);
    const text = Buffer.concat(stderr).toString('utf8');
    if (!text.includes('EADDRINUSE') || attempt === START_ATTEMPTS) {
      throw new Error(
        `the server on port ${String(port)} ${outcome === 'exited' ? 'exited' : 'never became ready'}: ${text}`,
      );
    }
  }
};
