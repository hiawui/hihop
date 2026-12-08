import { timingSafeEqual } from 'node:crypto';
import { isIPv6, type Socket } from 'node:net';
import type { Config, Destination } from '../../config/model.js';
import { AppError } from '../../errors.js';
import { type ByteReader, write } from '../codec/bytes.js';

const reasons = {
  200: 'Connection Established',
  400: 'Bad Request',
  403: 'Forbidden',
  405: 'Method Not Allowed',
  407: 'Proxy Authentication Required',
  431: 'Request Header Fields Too Large',
  502: 'Bad Gateway',
  504: 'Gateway Timeout',
} as const;

export function httpReply(socket: Socket, status: keyof typeof reasons) {
  const lines = [`HTTP/1.1 ${status} ${reasons[status]}`];
  if (status === 405) lines.push('Allow: CONNECT');
  if (status === 407)
    lines.push('Proxy-Authenticate: Basic realm="HiHop", charset="UTF-8"');
  if (status !== 200) lines.push('Connection: close', 'Content-Length: 0');
  return write(socket, Buffer.from(lines.join('\r\n') + '\r\n\r\n'));
}

function badRequest(): never {
  throw new AppError('HTTP_REQUEST', '无效 HTTP 代理请求');
}

function destination(authority: string): Destination {
  const match = /^(?:\[([0-9a-fA-F:.]+)\]|([a-zA-Z0-9._-]+)):(\d{1,5})$/.exec(
    authority,
  );
  if (!match) return badRequest();
  const [, ipv6, name, number] = match;
  const port = Number(number);
  if (
    port < 1 ||
    port > 65535 ||
    (ipv6 && !isIPv6(ipv6)) ||
    (name && name.length > 255)
  )
    return badRequest();
  return { host: ipv6 || name, port };
}

const endOfHead = Buffer.from('\r\n\r\n');
export async function httpHandshake(
  socket: Socket,
  config: Config,
  reader: ByteReader,
): Promise<Destination> {
  try {
    const raw = await reader.through(endOfHead, 16 * 1024);
    const [line, ...headers] = raw
      .toString('latin1', 0, raw.length - 4)
      .split('\r\n');
    const request = /^([A-Z]+) ([\x21-\x7e]+) HTTP\/1\.([01])$/.exec(line);
    if (!request) return badRequest();
    if (request[1] !== 'CONNECT')
      throw new AppError('HTTP_METHOD', '仅支持 HTTP CONNECT', 405);
    const target = destination(request[2]);
    let auth: string | undefined;
    let hasHost = false;
    for (const header of headers) {
      const field =
        /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):([\t\x20-\x7e\x80-\xff]*)$/.exec(
          header,
        );
      if (!field) return badRequest();
      const value = field[2].trim();
      switch (field[1].toLowerCase()) {
        case 'host':
          if (hasHost || !value) return badRequest();
          hasHost = true;
          break;
        case 'proxy-authorization':
          if (auth !== undefined) return badRequest();
          auth = value;
          break;
        case 'transfer-encoding':
          return badRequest();
        case 'content-length':
          if (value !== '0') return badRequest();
      }
    }
    if (request[3] === '1' && !hasHost) return badRequest();
    if (config.socks.auth) {
      const { username, password } = config.socks.auth;
      const token = /^Basic +([A-Za-z0-9+/]+=*)$/i.exec(auth ?? '')?.[1];
      const supplied = Buffer.from(token ?? '', 'ascii');
      const expected = Buffer.from(
        Buffer.from(`${username}:${password}`).toString('base64'),
        'ascii',
      );
      if (
        username.includes(':') ||
        supplied.length !== expected.length ||
        !timingSafeEqual(supplied, expected)
      )
        throw new AppError('HTTP_AUTH', 'HTTP 代理认证失败', 407);
    }
    reader.release();
    return target;
  } catch (error) {
    if (error instanceof AppError && !socket.destroyed) {
      const status =
        error.code === 'HEADER_TOO_LARGE'
          ? 431
          : error.status === 407
            ? 407
            : error.status === 405
              ? 405
              : 400;
      await httpReply(socket, status).catch(() => {});
    }
    throw error;
  }
}
