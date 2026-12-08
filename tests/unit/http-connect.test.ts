import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { test, type TestContext } from 'node:test';
import { initialConfig, type Config } from '../../src/config/model.js';
import { ByteReader, write } from '../../src/proxy/codec/bytes.js';
import { ProxyService } from '../../src/proxy/service.js';
import { Router } from '../../src/routing/router.js';
import { freePort, listen, socks } from '../helpers.js';

async function fixture(t: TestContext, configure?: (config: Config) => void) {
  const sockets = new Set<net.Socket>();
  function track(socket: net.Socket) {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    return socket;
  }
  let dials = 0;
  const target = net.createServer({ allowHalfOpen: true }, (socket) => {
    dials++;
    track(socket).pipe(socket);
  });
  const targetPort = await listen(target);
  let proxy: ProxyService | undefined;
  t.after(async () => {
    sockets.forEach((socket) => socket.destroy());
    await proxy?.stop();
    proxy?.router.close();
    await new Promise<void>((resolve) => target.close(() => resolve()));
  });
  const config = initialConfig();
  config.socks.port = await freePort();
  config.hosts['echo.test'] = '127.0.0.1';
  config.logLevel = 'silent';
  configure?.(config);
  proxy = new ProxyService(await Router.compile(config));
  await proxy.bind();
  proxy.activate();
  async function open() {
    const socket = track(net.connect(config.socks.port, '127.0.0.1'));
    await once(socket, 'connect');
    return { socket, reader: new ByteReader(socket, undefined, 3000) };
  }
  async function request(head: string) {
    const { socket, reader } = await open();
    try {
      await write(socket, Buffer.from(head));
      return await responseHead(reader);
    } finally {
      socket.destroy();
    }
  }
  return {
    open,
    request,
    targetPort,
    proxyPort: config.socks.port,
    authority: `echo.test:${targetPort}`,
    dials: () => dials,
  };
}

function connectHead(authority: string, header?: string) {
  return `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${header ? header + '\r\n' : ''}\r\n`;
}

async function responseHead(reader: ByteReader) {
  let head = '';
  while (!head.endsWith('\r\n\r\n')) {
    assert.ok(head.length < 8192, 'unterminated response head');
    head += (await reader.exact(1)).toString('latin1');
  }
  return head;
}

test('one listener accepts CONNECT and SOCKS5; split CONNECT preserves immediate tunnel bytes', async (t) => {
  const f = await fixture(t);
  const { socket, reader } = await f.open();
  const head = connectHead(f.authority);
  const payload = Buffer.from([0xff, 0x00, 0x05, 13, 10, 13, 10, 0x16]);
  await write(socket, Buffer.from(head.slice(0, 1)));
  await write(socket, Buffer.from(head.slice(1, -1)));
  await write(socket, Buffer.concat([Buffer.from(head.slice(-1)), payload]));
  assert.match(await responseHead(reader), /^HTTP\/1\.1 200\b/);
  assert.deepEqual(await reader.exact(payload.length), payload);
  socket.end('after-handshake');
  assert.equal((await reader.exact(15)).toString(), 'after-handshake');
  assert.equal(await reader.read(1, true), null);

  const legacy = await socks(
    f.proxyPort,
    'echo.test',
    f.targetPort,
    undefined,
    payload,
  );
  try {
    assert.deepEqual(await legacy.reader.exact(payload.length), payload);
  } finally {
    legacy.socket.destroy();
  }
  assert.equal(f.dials(), 2);
});

test('CONNECT shares listener credentials, challenges bad or missing auth before dialing', async (t) => {
  const f = await fixture(t, (config) => {
    config.socks.auth = { username: 'tester', password: 'test:only' };
  });
  const basic = (password: string) =>
    `Basic ${Buffer.from(`tester:${password}`).toString('base64')}`;
  for (const header of [
    undefined,
    `Proxy-Authorization: ${basic('wrong')}`,
    `Authorization: ${basic('test:only')}`,
  ]) {
    const response = await f.request(connectHead(f.authority, header));
    assert.match(response, /^HTTP\/1\.1 407\b/);
    assert.match(response, /\r\nProxy-Authenticate:[ \t]*Basic\b/i);
  }
  assert.equal(f.dials(), 0);
  const { socket, reader } = await f.open();
  await write(
    socket,
    Buffer.from(
      connectHead(f.authority, `proxy-authorization: ${basic('test:only')}`),
    ),
  );
  assert.match(await responseHead(reader), /^HTTP\/1\.1 200\b/);
  await write(socket, Buffer.from('payload'));
  assert.equal((await reader.exact(7)).toString(), 'payload');
  assert.equal(f.dials(), 1);
});

test('ordinary HTTP and malformed CONNECT targets are rejected without dialing', async (t) => {
  const f = await fixture(t);
  assert.match(
    await f.request(
      `GET http://${f.authority}/ HTTP/1.1\r\nHost: ${f.authority}\r\n\r\n`,
    ),
    /^HTTP\/1\.1 405\b/,
  );
  for (const invalid of [
    'echo.test',
    'echo.test:0',
    'echo.test:65536',
    `http://${f.authority}/`,
    `${f.authority}/path`,
    `user@${f.authority}`,
  ]) {
    assert.match(
      await f.request(connectHead(invalid)),
      /^HTTP\/1\.1 400\b/,
      invalid,
    );
  }
  assert.equal(f.dials(), 0);
});

test('CONNECT reports failed outbound and policy rejection instead of establishing a tunnel', async (t) => {
  const f = await fixture(t, (config) => {
    config.rules.unshift({
      type: 'DOMAIN',
      value: 'echo.test',
      noResolve: false,
      target: { kind: 'reject' },
    });
  });
  assert.match(await f.request(connectHead(f.authority)), /^HTTP\/1\.1 403\b/);
  assert.equal(f.dials(), 0);
  const unused = await freePort();
  assert.match(
    await f.request(connectHead(`127.0.0.1:${unused}`)),
    /^HTTP\/1\.1 502\b/,
  );
});
