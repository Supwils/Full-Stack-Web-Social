import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { closeServer } from './shutdown';

describe('closeServer', () => {
  it('closes realtime before the http server, then the adapter, then the DB', async () => {
    const order: string[] = [];
    const httpServer = createServer();
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    httpServer.on('close', () => order.push('http'));

    await closeServer({
      closeRealtime: async () => {
        order.push('realtime');
      },
      httpServer,
      closeRedisAdapter: async () => {
        order.push('redis');
      },
      disconnectDb: async () => {
        order.push('db');
      },
    });

    expect(order).toEqual(['realtime', 'http', 'redis', 'db']);
    expect(httpServer.listening).toBe(false);
  });

  it('still resolves when realtime already closed the http server', async () => {
    const httpServer = createServer();
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    let dbClosed = false;

    await closeServer({
      closeRealtime: () => new Promise<void>((resolve) => httpServer.close(() => resolve())),
      httpServer,
      closeRedisAdapter: async () => undefined,
      disconnectDb: async () => {
        dbClosed = true;
      },
    });

    expect(dbClosed).toBe(true);
  });
});
