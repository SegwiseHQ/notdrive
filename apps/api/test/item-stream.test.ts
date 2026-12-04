import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { serve } from '@hono/node-server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The route's own collaborators are stubbed: auth/workspace just set context,
// getItem is held open so a test can disconnect while it is still running.
const state = vi.hoisted(() => ({
  active: 0,
  releaseGetItem: [] as Array<() => void>,
  holdGetItem: false,
}));

vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
    c.set('user', { id: 'u1' });
    await next();
  },
}));
vi.mock('../src/middleware/workspace.js', () => ({
  requireWorkspace:
    () => async (c: { set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
      c.set('membership', { workspace_id: 'w1' });
      await next();
    },
}));
vi.mock('../src/services/items.js', () => ({
  getItem: () =>
    state.holdGetItem
      ? new Promise<void>((resolve) => state.releaseGetItem.push(resolve))
      : Promise.resolve(),
}));
vi.mock('../src/services/itemStream.js', () => ({
  subscribeToItem: () => {
    state.active++;
    return () => {
      state.active--;
    };
  },
}));

const { default: itemStream } = await import('../src/routes/itemStream.js');

let server: ReturnType<typeof serve>;
let port: number;

beforeAll(async () => {
  server = serve({ fetch: itemStream.fetch, port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => {
  server.close();
});

function openStream() {
  const socket = net.connect({ port, host: '127.0.0.1' });
  socket.on('error', () => {});
  socket.write('GET /i1 HTTP/1.1\r\nHost: test\r\nAccept: text/event-stream\r\n\r\n');
  return socket;
}

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  return check();
}

describe('GET /item-stream/:id', () => {
  it('unsubscribes when the client disconnects', async () => {
    state.holdGetItem = false;
    const socket = openStream();
    await new Promise((resolve) => socket.once('data', resolve));
    expect(state.active).toBe(1);
    socket.destroy();
    expect(await waitFor(() => state.active === 0)).toBe(true);
  });

  // Regression: a client that left while the access check was running used to
  // leave a stream (and its heartbeat timer and queued writes) behind forever.
  it('does not keep a stream for a client that left before it opened', async () => {
    state.holdGetItem = true;
    const socket = openStream();
    expect(await waitFor(() => state.releaseGetItem.length === 1)).toBe(true);
    socket.destroy();
    await new Promise((r) => setTimeout(r, 50));
    state.releaseGetItem.shift()?.();
    expect(await waitFor(() => state.active === 0)).toBe(true);
    // Give a leaked stream time to show up before asserting it did not.
    await new Promise((r) => setTimeout(r, 50));
    expect(state.active).toBe(0);
  });
});
