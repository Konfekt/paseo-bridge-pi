import { randomUUID } from "node:crypto";

/** The error a connection fails with when Paseo refuses its hello. */
export const HELLO_REJECTED = "Paseo hello rejected";

export interface PaseoSocket {
  send(data: string): void;
  close(): void;
  onopen: ((event: any) => void) | null;
  onerror: ((event: any) => void) | null;
  onclose: ((event: any) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
}

/** Paseo admits hello asynchronously. Socket open (and even sending hello)
 * does not permit session requests; status.server_info acknowledges admission. */
export function createPaseoWsConnection(
  ws: PaseoSocket,
  hello: Record<string, unknown>,
  {
    timeoutMs = 5000,
    log = (_message: string) => {},
    onServerInfo = (_info: Record<string, unknown>) => {},
  } = {},
) {
  let failure: Error | undefined;
  let admitted = false;
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  // Connections may close before their first request.
  void ready.catch(() => {});
  const pending = new Map<string, {
    resolve: (payload: any) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  const handshakeTimer = setTimeout(() => fail(new Error("Paseo hello timeout")), timeoutMs);

  function fail(error: Error) {
    if (failure) return;
    failure = error;
    clearTimeout(handshakeTimer);
    rejectReady(error);
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
    try { ws.close(); } catch { /* already closed */ }
  }

  ws.onopen = () => {
    if (failure) return;
    try { ws.send(JSON.stringify(hello)); }
    catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
  };
  ws.onerror = () => fail(new Error("Paseo connection error"));
  ws.onclose = () => fail(new Error("Paseo connection closed"));
  ws.onmessage = (event) => {
    if (failure) return;
    let msg: any;
    try { msg = JSON.parse(String(event.data)); } catch { return; }
    if (msg?.type === "hello.rejected") {
      fail(new Error(HELLO_REJECTED));
      return;
    }
    if (msg?.type !== "session") return;
    const payload = msg.message?.payload;
    if (msg.message?.type === "status" && payload?.status === "server_info") {
      admitted = true;
      clearTimeout(handshakeTimer);
      resolveReady();
      // Observers (for example the version warning) must not break admission.
      try { onServerInfo(payload); } catch (error) { log(`server_info observer failed: ${String(error)}`); }
      return;
    }
    if (!admitted) return;
    const request = pending.get(payload?.requestId);
    if (!request) return;
    pending.delete(payload.requestId);
    clearTimeout(request.timer);
    log(`paseo sync response received for ${payload.requestId}`);
    request.resolve(payload);
  };

  async function requestWithId(requestId: string, message: Record<string, unknown>): Promise<any> {
    await ready;
    if (failure) throw failure;
    if (pending.has(requestId)) throw new Error(`Duplicate Paseo request: ${requestId}`);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error("Paseo request timeout"));
      }, timeoutMs);
      pending.set(requestId, { resolve, reject, timer });
      try {
        log(`paseo sync sending ${String(message.type ?? "unknown")} (requestId=${requestId})`);
        ws.send(JSON.stringify({ type: "session", message }));
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
  return {
    ready,
    request(build: (requestId: string) => Record<string, unknown>) {
      const requestId = randomUUID();
      return requestWithId(requestId, build(requestId));
    },
    requestWithId,
    close() { fail(new Error("Paseo connection closed")); },
  };
}

export type PaseoWsConnection = ReturnType<typeof createPaseoWsConnection>;

/** Use `first`, or the connection `fallback` opens if Paseo refuses the first hello. */
export function withHelloFallback(first: PaseoWsConnection, fallback: () => PaseoWsConnection): PaseoWsConnection {
  let current = first;
  let closed = false;
  const settled = first.ready.then(() => first, (error: Error) => {
    if (closed || error.message !== HELLO_REJECTED) throw error;
    current = fallback();
    return current;
  });
  const ready = settled.then((conn) => conn.ready);
  void ready.catch(() => {});
  return {
    ready,
    request: async (build) => (await settled).request(build),
    requestWithId: async (requestId, message) => (await settled).requestWithId(requestId, message),
    close() {
      closed = true;
      current.close();
    },
  };
}
