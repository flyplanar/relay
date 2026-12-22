import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Config } from './config.ts';
import { BodyMemory, Budget, visitorKey } from './limits.ts';
import { invitePage, PAGE_POLICY } from './pages.ts';
import type { Slot, Store } from './store.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const KIB = 1024;
export const PACKET_LIMIT: Record<Slot, number> = { history: 512 * KIB, upcoming: 64 * KIB };
/** Nonce, one block and tag: anything shorter is not an AES-GCM packet. */
const PACKET_MIN = 12 + 16 + 16;
const JSON_LIMIT = KIB;

/** Per visitor. Many phones share one address behind a mobile operator: these are abuse limits, not quotas. */
export const LIMITS = {
  requestsPerMinute: 300,
  spacesPerDay: 60,
  bytesPerHour: 32 * KIB * KIB,
};

class Refusal extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra: Record<string, unknown>;
  readonly retryAfter: number;
  constructor(status: number, code: string, extra: Record<string, unknown> = {}, retryAfter = 0) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
    this.retryAfter = retryAfter;
  }
}

const sha256 = (value: Uint8Array) => createHash('sha256').update(value).digest();

/** Decodes exactly `bytes` bytes of unpadded base64url, and refuses every other spelling of them. */
function secret(value: unknown, bytes: number): Buffer | null {
  if (typeof value !== 'string' || value.length !== Math.ceil((bytes * 4) / 3)) return null;
  const decoded = Buffer.from(value, 'base64url');
  return decoded.length === bytes && decoded.toString('base64url') === value ? decoded : null;
}

const SPACE_PATH = /^\/v1\/spaces\/([A-Za-z0-9_-]{22})(?:\/(claim|packets\/(history|upcoming)))?$/;

export interface Relay {
  server: Server;
  /** Answers since the last call, by status class. No address, no identifier. */
  counts(): Record<string, number>;
}

export function createRelay(config: Config, store: Store, now: () => number = Date.now, log: (line: string) => void = console.error): Relay {
  const requests = new Budget(LIMITS.requestsPerMinute, MINUTE, now);
  const creations = new Budget(LIMITS.spacesPerDay, 24 * HOUR, now);
  const uploads = new Budget(LIMITS.bytesPerHour, HOUR, now);
  const memory = new BodyMemory(32 * KIB * KIB, 2 * KIB * KIB);
  const page = invitePage(config.privacyUrl);
  let counts: Record<string, number> = {};

  const send = (res: ServerResponse, status: number, headers: Record<string, string | number> = {}, body?: string | Buffer) => {
    const group = `${Math.floor(status / 100)}xx`;
    counts[group] = (counts[group] ?? 0) + 1;
    res.writeHead(status, {
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
      'strict-transport-security': 'max-age=63072000',
      'x-content-type-options': 'nosniff',
      ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }),
      ...headers,
    });
    res.end(body);
  };
  const json = (res: ServerResponse, status: number, value: unknown, headers: Record<string, string | number> = {}) =>
    send(res, status, { 'content-type': 'application/json; charset=utf-8', ...headers }, JSON.stringify(value));

  const visitor = (req: IncomingMessage): string => {
    const header = config.clientIpHeader ? req.headers[config.clientIpHeader] : undefined;
    const key = visitorKey(config.clientIpHeader ? (typeof header === 'string' ? header : undefined) : req.socket.remoteAddress);
    if (!key) throw new Refusal(400, 'proxy_required');
    return key;
  };

  const allow = (budget: Budget, key: string, amount = 1) => {
    const seconds = budget.wait(key, amount);
    if (seconds) throw new Refusal(429, 'slow_down', {}, seconds);
  };

  async function receive(req: IncomingMessage, who: string, limit: number): Promise<Buffer> {
    if (req.headers['content-encoding']) throw new Refusal(415, 'no_encoding');
    const declared = req.headers['content-length'] === undefined ? limit : Number(req.headers['content-length']);
    if (declared > limit) throw new Refusal(413, 'too_large');
    const release = memory.reserve(who, declared);
    if (!release) throw new Refusal(503, 'busy', {}, 5);
    try {
      const parts: Buffer[] = [];
      let size = 0;
      // Left open on refusal, so that the answer still reaches the visitor.
      for await (const part of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        size += part.length;
        if (size > limit) throw new Refusal(413, 'too_large');
        parts.push(part);
      }
      return Buffer.concat(parts, size);
    } finally {
      release();
    }
  }

  async function object(req: IncomingMessage, who: string): Promise<Record<string, unknown>> {
    const body = await receive(req, who, JSON_LIMIT);
    try {
      const value: unknown = JSON.parse(body.toString('utf8'));
      if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {}
    throw new Refusal(400, 'invalid_body');
  }

  const token = (req: IncomingMessage): Buffer | null => {
    const value = secret(/^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1], 32);
    return value && sha256(value);
  };

  async function space(req: IncomingMessage, res: ServerResponse, who: string, match: RegExpExecArray): Promise<void> {
    const id = secret(match[1], 16);
    const action = match[2];
    const slot = match[3] as Slot | undefined;
    const method = req.method ?? '';
    /** The same answer whether the space, the token or the invitation is wrong. */
    const unknown = () => new Refusal(404, 'not_found');
    if (!id) throw unknown();

    if (action === 'claim') {
      if (method !== 'POST') throw new Refusal(405, 'method_not_allowed');
      const body = await object(req, who);
      const invite = secret(body.invite, 32);
      const reader = secret(body.reader, 32);
      if (!invite || !reader) throw new Refusal(400, 'invalid_body');
      const result = store.claim(id, sha256(invite), reader);
      if (result === 'unknown') throw unknown();
      if (result === 'used') throw new Refusal(409, 'invite_used');
      if (result === 'closed') throw new Refusal(410, 'gone');
      return json(res, 200, { packets: store.revisions(id) });
    }

    const hash = token(req);
    if (!hash) throw unknown();

    if (!action && method === 'PUT') {
      const body = await object(req, who);
      const invite = secret(body.invite, 32);
      const reader = secret(body.reader, 32);
      const given = invite ?? reader;
      // Exactly one of the two, and never the owner's own token.
      if (!given || Object.keys(body).length !== 1 || given.equals(hash)) throw new Refusal(400, 'invalid_body');
      allow(creations, who);
      const result = store.create(id, hash, invite ? { invite } : { reader: given });
      if (result === 'created') {
        creations.spend(who);
        return json(res, 201, {});
      }
      if (result === 'exists') return json(res, 200, {});
      if (result === 'closed') throw new Refusal(410, 'gone');
      if (result === 'full') throw new Refusal(507, 'relay_full');
      throw new Refusal(409, 'conflict');
    }

    const opened = store.open(id, hash);
    if (!opened) throw unknown();
    const { role } = opened;
    const { closedBy } = opened.space;

    if (!action && method === 'DELETE') {
      if (!closedBy) store.close(id, role);
      return send(res, 204);
    }
    if (closedBy) throw new Refusal(410, 'gone', { closedBy });

    if (!action) {
      if (method !== 'GET') throw new Refusal(405, 'method_not_allowed');
      const packets = store.revisions(id);
      if (role === 'reader') return json(res, 200, { role, packets });
      const { reader, claimedDay, inviteExpires } = opened.space;
      return json(res, 200, {
        role,
        packets,
        reader: reader?.toString('base64url') ?? null,
        joinedOn: claimedDay === null ? null : new Date(claimedDay * 86_400_000).toISOString().slice(0, 10),
        inviteExpiresAt: reader ? null : new Date(inviteExpires).toISOString(),
      });
    }

    if (!slot) throw new Refusal(404, 'not_found');
    if (method === 'GET') {
      if (role !== 'reader') throw new Refusal(403, 'readers_only');
      const packet = store.read(id, slot);
      if (!packet) throw new Refusal(404, 'empty');
      const etag = `"${packet.revision}"`;
      if (req.headers['if-none-match'] === etag) return send(res, 304, { etag });
      return send(res, 200, { 'content-type': 'application/octet-stream', etag, 'relay-revision': packet.revision }, packet.body);
    }
    if (method === 'PUT') {
      if (role !== 'owner') throw new Refusal(403, 'owner_only');
      const given = req.headers['relay-revision'];
      const revision = typeof given === 'string' && /^[1-9]\d{0,15}$/.test(given) ? Number(given) : NaN;
      if (!Number.isSafeInteger(revision)) throw new Refusal(400, 'invalid_revision');
      // Counted before it is received, so that parallel uploads cannot all fit in the same room.
      const limit = PACKET_LIMIT[slot];
      const size = Math.min(Number(req.headers['content-length'] ?? limit), limit);
      allow(uploads, who, size);
      uploads.spend(who, size);
      const body = await receive(req, who, limit);
      if (body.length < PACKET_MIN) throw new Refusal(400, 'invalid_body');
      const result = store.write(id, slot, revision, body);
      if (result === 'closed') throw new Refusal(410, 'gone');
      if (result === 'stale') throw new Refusal(409, 'stale_revision', { revision: store.revisions(id)[slot] });
      if (result === 'full') throw new Refusal(507, 'relay_full');
      return send(res, 204);
    }
    throw new Refusal(405, 'method_not_allowed');
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Links people open are named after what they do (/share/), so that others can be added; the API is under /v1.
    // No route takes a query string, so secrets cannot end up in one by mistake.
    const url = req.url ?? '';
    const reading = req.method === 'GET' || req.method === 'HEAD';
    // For the container's own check. Not counted, so not answered to anyone else.
    if (url === '/healthz' && reading && req.socket.remoteAddress === '127.0.0.1') {
      store.ping();
      return send(res, 200, { 'content-type': 'text/plain; charset=utf-8' }, 'ok');
    }
    const who = visitor(req);
    allow(requests, who);
    requests.spend(who);

    const match = SPACE_PATH.exec(url);
    if (match) return space(req, res, who, match);
    if (reading && (url === '/' || url === '/share' || url === '/share/')) {
      return send(res, 200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PAGE_POLICY }, page);
    }
    if (reading && url === '/robots.txt') return send(res, 200, { 'content-type': 'text/plain; charset=utf-8' }, 'User-agent: *\nDisallow: /\n');
    if (reading && url === '/.well-known/apple-app-site-association' && config.appleAppIds.length) {
      return json(res, 200, { applinks: { details: [{ appIDs: config.appleAppIds, components: [{ '/': '/share' }, { '/': '/share/' }] }] } });
    }
    throw new Refusal(404, 'not_found');
  }

  const server = createServer(
    { requestTimeout: 30_000, headersTimeout: 10_000, keepAliveTimeout: 65_000, connectionsCheckingInterval: 5_000, maxHeaderSize: 8 * KIB, requireHostHeader: true },
    (req, res) => {
      handle(req, res).catch((error: unknown) => {
        if (res.headersSent || res.destroyed) return void res.destroy();
        // The rest of a refused body is not worth reading.
        const close: Record<string, string> = req.complete ? {} : { connection: 'close' };
        if (error instanceof Refusal) {
          const wait: Record<string, string> = error.retryAfter ? { 'retry-after': String(error.retryAfter) } : {};
          return json(res, error.status, { error: error.code, ...error.extra }, { ...close, ...wait });
        }
        // A visitor who hung up is not an error of the relay.
        if (req.destroyed && !req.complete) return void res.destroy();
        log(JSON.stringify({ level: 'error', message: error instanceof Error ? (error.stack ?? error.message) : 'unknown error' }));
        json(res, 500, { error: 'internal' }, close);
      });
    },
  );
  server.maxConnections = 512;
  server.maxHeadersCount = 64;

  return {
    server,
    counts() {
      const result = counts;
      counts = {};
      return result;
    },
  };
}
