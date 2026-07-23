import assert from 'node:assert/strict';
import { test } from 'node:test';

import { WebSocket, WebSocketServer } from 'ws';

import JSONRPCWebSocket, { decode, encode, SocketEvent } from './dist/index.js';

const EVENT_TIMEOUT = 1_000;

const delay = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitForCondition(predicate, timeout = EVENT_TIMEOUT) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for state');
    await delay(5);
  }
}

function waitForEvent(client, event, timeout = EVENT_TIMEOUT) {
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      unsubscribe();
      reject(new Error(`Timed out waiting for ${event}`));
    }, timeout);
    const unsubscribe = client.once(event, (data) => {
      clearTimeout(timeoutId);
      resolve(data);
    });
  });
}

async function createServer(onConnection) {
  const server = new WebSocketServer({ port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  server.on('connection', onConnection);
  const address = server.address();

  return {
    server,
    url: `ws://127.0.0.1:${address.port}`,
  };
}

async function closeServer(server) {
  for (const socket of server.clients) socket.terminate();
  await new Promise((resolve) => server.close(resolve));
}

class ControlledWebSocket {
  static instances = [];

  readyState = 0;

  sentMessages = [];

  constructor(url) {
    this.url = url;
    ControlledWebSocket.instances.push(this);
  }

  open() {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }

  close(code = 1000, reason = '') {
    this.readyState = 3;
    this.closeArgs = { code, reason };
  }

  disconnect() {
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: 'connection lost' });
  }

  message(value) {
    const data = encode(value);
    this.onmessage?.({
      data: data.buffer.slice(
        data.byteOffset,
        data.byteOffset + data.byteLength,
      ),
    });
  }

  send(data) {
    this.sentMessages.push(decode(new Uint8Array(data)));
  }
}

function createControlledClient(t, options = {}) {
  const originalWebSocket = globalThis.WebSocket;
  ControlledWebSocket.instances = [];
  globalThis.WebSocket = ControlledWebSocket;
  const client = new JSONRPCWebSocket({
    url: 'ws://first',
    reconnectInterval: 5,
    ...options,
  });

  t.after(() => {
    client.close();
    globalThis.WebSocket = originalWebSocket;
  });

  return client;
}

test('emits Reconnected after Open only when a reconnect succeeds', async (t) => {
  globalThis.WebSocket = WebSocket;
  const events = [];
  let connectionCount = 0;
  const { server, url } = await createServer((socket) => {
    connectionCount += 1;
    if (connectionCount === 1) setTimeout(() => socket.terminate(), 10);
  });
  const client = new JSONRPCWebSocket({
    url,
    reconnectInterval: 10,
    maxReconnectAttempts: 2,
  });
  t.after(async () => {
    client.close();
    await closeServer(server);
  });

  client.on(SocketEvent.Open, () => events.push(SocketEvent.Open));
  client.on(SocketEvent.Close, () => events.push(SocketEvent.Close));
  client.on(SocketEvent.Reconnecting, () =>
    events.push(SocketEvent.Reconnecting),
  );
  client.on(SocketEvent.Reconnected, () =>
    events.push(SocketEvent.Reconnected),
  );

  await waitForEvent(client, SocketEvent.Reconnected);

  assert.equal(connectionCount, 2);
  assert.deepEqual(events, [
    SocketEvent.Open,
    SocketEvent.Close,
    SocketEvent.Reconnecting,
    SocketEvent.Open,
    SocketEvent.Reconnected,
  ]);
});

test('reconnectToUrl preserves existing listeners', (t) => {
  const client = createControlledClient(t);
  let openCount = 0;
  client.on(SocketEvent.Open, () => {
    openCount += 1;
  });

  ControlledWebSocket.instances[0].open();
  client.reconnectToUrl('ws://second');
  ControlledWebSocket.instances[1].open();

  assert.equal(openCount, 2);
});

test('reconnectToUrl ignores messages from the replaced transport', (t) => {
  const client = createControlledClient(t);
  const firstTransport = ControlledWebSocket.instances[0];
  firstTransport.open();
  client.reconnectToUrl('ws://second');
  const secondTransport = ControlledWebSocket.instances[1];
  secondTransport.open();
  const methods = [];
  client.on(SocketEvent.Message, ({ data }) => methods.push(data.method));

  firstTransport.message({ jsonrpc: '2.0', method: 'stale' });
  secondTransport.message({ jsonrpc: '2.0', method: 'current' });

  assert.deepEqual(methods, ['current']);
});

test('reconnectToUrl ignores a delayed close from the replaced transport', async (t) => {
  const client = createControlledClient(t);
  const firstTransport = ControlledWebSocket.instances[0];
  firstTransport.open();
  client.reconnectToUrl('ws://second');
  ControlledWebSocket.instances[1].open();

  firstTransport.disconnect();
  await delay(20);

  assert.equal(ControlledWebSocket.instances.length, 2);
});

test('does not emit Reconnected for a transport replaced by its Open listener', async (t) => {
  const client = createControlledClient(t);
  ControlledWebSocket.instances[0].open();
  ControlledWebSocket.instances[0].disconnect();
  await delay(10);
  const events = [];
  let openCount = 0;
  client.on(SocketEvent.Open, () => {
    openCount += 1;
    events.push(SocketEvent.Open);
    if (openCount === 1) client.reconnectToUrl('ws://third');
  });
  client.on(SocketEvent.Reconnected, () =>
    events.push(SocketEvent.Reconnected),
  );

  ControlledWebSocket.instances[1].open();
  assert.deepEqual(events, [SocketEvent.Open]);
  ControlledWebSocket.instances[2].open();

  assert.deepEqual(events, [
    SocketEvent.Open,
    SocketEvent.Open,
    SocketEvent.Reconnected,
  ]);
});

test('does not schedule auto reconnect after a Close listener replaces the transport', async (t) => {
  const client = createControlledClient(t, { maxReconnectAttempts: 1 });
  let reconnectingCount = 0;
  client.on(SocketEvent.Reconnecting, () => {
    reconnectingCount += 1;
  });
  client.on(SocketEvent.Close, () => {
    client.reconnectToUrl('ws://second');
  });

  ControlledWebSocket.instances[0].open();
  ControlledWebSocket.instances[0].disconnect();
  ControlledWebSocket.instances[1].open();
  await delay(10);

  assert.equal(reconnectingCount, 0);
  assert.equal(ControlledWebSocket.instances.length, 2);
});

test('reconnectToUrl emits Reconnected even before the first Open', (t) => {
  const client = createControlledClient(t);
  const events = [];
  client.on(SocketEvent.Open, () => events.push(SocketEvent.Open));
  client.on(SocketEvent.Reconnected, () =>
    events.push(SocketEvent.Reconnected),
  );

  client.reconnectToUrl('ws://second');
  ControlledWebSocket.instances[1].open();

  assert.deepEqual(events, [SocketEvent.Open, SocketEvent.Reconnected]);
});

test('emits ReconnectFailed once after the configured attempts', async (t) => {
  const client = createControlledClient(t, { maxReconnectAttempts: 2 });
  const attempts = [];
  let failedCount = 0;
  client.on(SocketEvent.Reconnecting, ({ attempt }) => attempts.push(attempt));
  client.on(SocketEvent.ReconnectFailed, () => {
    failedCount += 1;
  });

  ControlledWebSocket.instances[0].open();
  ControlledWebSocket.instances[0].disconnect();
  await delay(10);
  ControlledWebSocket.instances[1].disconnect();
  await delay(10);
  ControlledWebSocket.instances[2].disconnect();
  await delay(10);

  assert.deepEqual(attempts, [1, 2]);
  assert.equal(failedCount, 1);
});

test('close cancels a scheduled reconnect', async (t) => {
  const client = createControlledClient(t);
  ControlledWebSocket.instances[0].open();
  ControlledWebSocket.instances[0].disconnect();

  client.close();
  await delay(20);

  assert.equal(ControlledWebSocket.instances.length, 1);
});

test('close from a Reconnecting listener cancels the pending timer', (t) => {
  const client = createControlledClient(t, { reconnectInterval: 60_000 });
  client.on(SocketEvent.Reconnecting, () => client.close());

  ControlledWebSocket.instances[0].open();
  ControlledWebSocket.instances[0].disconnect();

  assert.equal(Reflect.get(client, 'reconnectTimeoutId'), null);
});

test('heartbeat sends notifications while open and stops after close', async (t) => {
  globalThis.WebSocket = WebSocket;
  const methods = [];
  const { server, url } = await createServer((socket) => {
    socket.on('message', (data) => {
      methods.push(decode(new Uint8Array(data)).method);
    });
  });
  const client = new JSONRPCWebSocket({
    url,
    autoReconnect: false,
    heartbeatInterval: 10,
    heartbeatMethod: 'ping',
  });
  t.after(async () => {
    client.close();
    await closeServer(server);
  });

  await waitForEvent(client, SocketEvent.Open);
  await waitForCondition(() => methods.includes('ping'));
  client.close();
  const countAfterClose = methods.length;
  await delay(30);

  assert.ok(countAfterClose >= 1);
  assert.ok(methods.every((method) => method === 'ping'));
  assert.equal(methods.length, countAfterClose);
});

test('does not replay a request rejected by a closed transport', async (t) => {
  globalThis.WebSocket = WebSocket;
  let connectionCount = 0;
  const receivedPerConnection = [];
  const { server, url } = await createServer((socket) => {
    const connectionIndex = connectionCount;
    connectionCount += 1;
    receivedPerConnection[connectionIndex] = 0;
    socket.on('message', () => {
      receivedPerConnection[connectionIndex] += 1;
      if (connectionIndex === 0) socket.terminate();
    });
  });
  const client = new JSONRPCWebSocket({
    url,
    reconnectInterval: 10,
    maxReconnectAttempts: 2,
  });
  t.after(async () => {
    client.close();
    await closeServer(server);
  });

  await waitForEvent(client, SocketEvent.Open);
  const reconnected = waitForEvent(client, SocketEvent.Reconnected);
  await assert.rejects(
    client.request({ method: 'createTask' }),
    /Connection closed/,
  );
  await reconnected;
  await delay(20);

  assert.deepEqual(receivedPerConnection, [1, 0]);
});
