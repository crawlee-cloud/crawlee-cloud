import type { Socket } from 'node:net';

const pending = new WeakMap<Socket, { fns: Set<() => void>; fire: () => void }>();

/**
 * Runs `fn` once when the socket closes. Any number of callers share one 'close' listener on the socket (pipelined
 * requests would otherwise pile up listeners), which is removed when the last of them is released.
 * Returns the release function.
 */
export function onSocketClose(sock: Socket, fn: () => void): () => void {
  // already closed (or during the close event itself, when a callback adds another): 'close' will not come again
  if (sock.destroyed) {
    queueMicrotask(() => {
      try {
        fn();
      } catch {
        // as for the others: a callback must not break its caller
      }
    });
    return () => {};
  }
  let e = pending.get(sock);
  if (!e) {
    const fns = new Set<() => void>();
    const fire = () => {
      pending.delete(sock);
      for (const f of [...fns]) {
        try {
          f();
        } catch {
          // one callback must not stop the others
        }
      }
      fns.clear();
    };
    e = { fns, fire };
    pending.set(sock, e);
    sock.once('close', fire);
  }
  const entry = e;
  entry.fns.add(fn);
  return () => {
    if (!entry.fns.delete(fn)) return;
    if (entry.fns.size === 0 && pending.get(sock) === entry) {
      pending.delete(sock);
      sock.off('close', entry.fire);
    }
  };
}
