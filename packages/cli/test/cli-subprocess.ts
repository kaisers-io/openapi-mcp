import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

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

// A loopback port the OS has just assigned and released, for `serve --http
// --port`: the CLI needs the number up front (its Host allowlist names it). A
// fixed port collides with any other run on the same machine, a parallel
// worktree or a second CI job, and the test may then talk to that run's server.
export const freePort = async (): Promise<number> => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
};
