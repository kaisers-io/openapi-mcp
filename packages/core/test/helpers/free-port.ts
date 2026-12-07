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

const START_ATTEMPTS = 3;

// Builds a server for a fresh port and listens on it. The port is not reserved
// between freePort and listen(), so a server that loses it to another process
// (EADDRINUSE) is built again for a new port; `make` builds everything that
// names the port. The server is our own, so a successful listen() is proof
// enough that requests to the port reach it.
export const listenOnFreePort = async <Server extends { listen: () => Promise<void> }>(
  make: (port: number) => Server | Promise<Server>,
): Promise<{ server: Server; port: number }> => {
  for (let attempt = 1; ; attempt += 1) {
    const port = await freePort();
    const server = await make(port);
    try {
      await server.listen();
      return { server, port };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || attempt === START_ATTEMPTS) {
        throw error;
      }
    }
  }
};
