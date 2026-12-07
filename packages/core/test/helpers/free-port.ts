import { once } from 'node:events';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';

// A loopback port the OS has just assigned and released, for a server whose
// port must be known before it listens (its Host allowlist and audience name
// the port). A fixed port collides with any other run on the same machine, a
// parallel worktree or a second CI job, and with another suite in this run
// that picked the same number.
export const freePort = async (): Promise<number> => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
};
