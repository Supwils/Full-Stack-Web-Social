import type { Server as HttpServer } from 'node:http';

export interface ShutdownSteps {
  /** Disconnects every socket and closes the Socket.IO engine. */
  closeRealtime: () => Promise<void>;
  httpServer: HttpServer;
  closeRedisAdapter: () => Promise<void>;
  disconnectDb: () => Promise<void>;
}

/**
 * Resolves once the http server has no connections left. A second close (Socket.IO
 * already closed it) still waits for the 'close' event; its NOT_RUNNING error is moot.
 */
function closeHttp(server: HttpServer): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

/**
 * The graceful-shutdown order. Realtime goes first: `httpServer.close()` waits
 * for every open connection, and an open websocket never ends on its own, so
 * with one client connected the old order sat until the 10 s force-exit (code 1)
 * and never reached the Redis adapter or the DB pool.
 */
export async function closeServer(steps: ShutdownSteps): Promise<void> {
  await steps.closeRealtime();
  await closeHttp(steps.httpServer);
  await steps.closeRedisAdapter();
  await steps.disconnectDb();
}
