import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { Variables } from '../context.js';
import { requireAuth } from '../middleware/auth.js';
import { requireWorkspace } from '../middleware/workspace.js';
import { subscribeToItem } from '../services/itemStream.js';
import { getItem } from '../services/items.js';

const app = new Hono<{ Variables: Variables }>();
app.use('*', requireAuth, requireWorkspace('viewer'));

/**
 * Live updates for a single item — server-sent events.
 *
 * Wire format: one `data: {json}\n\n` line per event. Frontend uses EventSource
 * to subscribe; events fire whenever someone patches/moves/archives/etc. the
 * item via the API.
 *
 * Access control: same visibility check as GET /items/:id — if the caller
 * can't see the item right now, the stream 404s. We don't re-check on every
 * event because visibility flips (private<->workspace) emit an 'updated'
 * event the client should handle by refetching the item; the next refetch
 * will return 404 if access was revoked.
 *
 * Connection hygiene: a 15s comment heartbeat keeps proxies (Traefik,
 * Amplify rewrites, CloudFront) from closing the idle connection.
 */
app.get('/:id', async (c) => {
  const m = c.get('membership');
  const user = c.get('user');
  const id = c.req.param('id');

  // Auth check before opening the stream. Reuses the visibility-aware lookup
  // so private items don't even start a connection for non-owners.
  await getItem(m.workspace_id, user.id, id);

  return streamSSE(c, async (stream) => {
    // Resolves when the client is gone. stream.onAbort alone is not enough:
    // on Node it only fires when @hono/node-server cancels the body, and
    // before 2.1.8 that never happened if the client disconnected while the
    // auth/getItem queries above were still running. The request
    // signal is aborted on disconnect in every case, so watch it as well.
    const signal = c.req.raw.signal;
    const disconnected = new Promise<void>((resolve) => {
      stream.onAbort(resolve);
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), { once: true });
    });

    // Writes that have not been flushed to the socket yet. Writes are
    // fire-and-forget, so a client that stops reading would otherwise make
    // them queue up in memory forever.
    let unflushed = 0;
    const send = (message: { event: string; data: string }) => {
      unflushed++;
      void stream.writeSSE(message).finally(() => {
        unflushed--;
      });
    };

    // Initial event so the client knows the connection is live.
    send({ event: 'ready', data: JSON.stringify({ at: Date.now() }) });

    // Pipe item changes from the in-memory pub/sub into the response stream.
    const unsub = subscribeToItem(id, (event) => {
      send({ event: 'change', data: JSON.stringify(event) });
    });

    // Heartbeat to prevent proxy-side idle timeouts (Vite/Amplify/Traefik
    // close idle TCP after ~30-60s). If the previous writes still have not
    // reached the socket a full interval later, the client is not reading:
    // drop the stream (EventSource reconnects on its own).
    const heartbeat = setInterval(() => {
      if (unflushed > 0) {
        stream.abort();
        return;
      }
      send({ data: '', event: 'ping' });
    }, 15_000);

    await disconnected;

    clearInterval(heartbeat);
    unsub();
    stream.abort();
  });
});

export default app;
