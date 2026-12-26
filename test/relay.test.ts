import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, beforeEach, test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { readConfig } from '../src/config.ts';
import { createRelay, LIMITS, PACKET_LIMIT } from '../src/server.ts';
import { IDLE_DAYS, INVITE_DAYS, Store, TOMBSTONE_DAYS } from '../src/store.ts';
import { hash, link, newSpace, newToken, open, parseLink, seal, type OwnerSide, type Slot } from './client.ts';

const DAY = 86_400_000;
const START = Date.UTC(2026, 11, 22, 12);
const cleanups: (() => void)[] = [];
after(() => cleanups.forEach((clean) => clean()));

async function start(env: Record<string, string> = {}, over: { maxStorage?: number; maxSpaces?: number } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'relay-'));
  const clock = { now: START };
  const config = { ...readConfig({ RELAY_DATA_DIR: dataDir, ...env }), ...over };
  const store = new Store({ ...config, now: () => clock.now });
  const lines: string[] = [];
  const relay = createRelay(config, store, () => clock.now, (line) => lines.push(line));
  await new Promise<void>((done) => relay.server.listen(0, '127.0.0.1', done));
  const { port } = relay.server.address() as AddressInfo;
  cleanups.push(() => {
    relay.server.closeAllConnections();
    relay.server.close();
    store.shut();
    rmSync(dataDir, { recursive: true });
  });
  const call = (method: string, path: string, options: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...(options.token ? { authorization: `Bearer ${options.token}` } : {}), ...options.headers },
      ...(options.body === undefined ? {} : { body: options.body instanceof Uint8Array ? (options.body as Uint8Array<ArrayBuffer>) : JSON.stringify(options.body) }),
    });
  return { call, clock, store, relay, dataDir, port, lines };
}
type World = Awaited<ReturnType<typeof start>>;

let w: World;
beforeEach(async () => {
  w = await start();
});

const create = async (world: World, s: OwnerSide) => world.call('PUT', `/v1/spaces/${s.id}`, { token: s.owner, body: { invite: await hash(s.invite) } });
const claim = async (world: World, s: OwnerSide, reader: string, invite = s.invite) =>
  world.call('POST', `/v1/spaces/${s.id}/claim`, { body: { invite, reader: await hash(reader) } });
const put = (world: World, s: OwnerSide, slot: Slot, revision: number | string, body: Uint8Array, token = s.owner) =>
  world.call('PUT', `/v1/spaces/${s.id}/packets/${slot}`, { token, body, headers: { 'relay-revision': String(revision) } });
const get = (world: World, s: OwnerSide, slot: Slot, token: string, headers = {}) => world.call('GET', `/v1/spaces/${s.id}/packets/${slot}`, { token, headers });
const error = async (response: Response) => [response.status, ((await response.json()) as { error: string }).error];

async function friends(world: World) {
  const s = newSpace();
  const reader = newToken();
  assert.equal((await create(world, s)).status, 201);
  assert.equal((await claim(world, s, reader)).status, 200);
  return { s, reader };
}
const packet = (size = 1024, fill = 7) => Buffer.alloc(size, fill);

test('a friend follows, reads the flights and sees them change', async () => {
  const s = newSpace();
  const flights = [{ number: 'AF1234', date: '2026-12-24', from: 'NCE', to: 'CDG', status: 'scheduled' }];
  assert.equal((await create(w, s)).status, 201);
  assert.equal((await put(w, s, 'upcoming', 1, await seal(s.key, s.id, 'upcoming', 1, flights))).status, 204);

  const received = parseLink(link('https://relay.example', s))!;
  const reader = newToken();
  assert.deepEqual(await (await claim(w, { ...s, ...received }, reader)).json(), { packets: { history: 0, upcoming: 1 } });
  const first = await get(w, s, 'upcoming', reader);
  assert.equal(first.headers.get('relay-revision'), '1');
  assert.deepEqual(await open(received.key, s.id, 'upcoming', 1, Buffer.from(await first.arrayBuffer())), flights);

  assert.equal((await get(w, s, 'upcoming', reader, { 'if-none-match': '"1"' })).status, 304);
  flights[0]!.status = 'delayed';
  await put(w, s, 'upcoming', 2, await seal(s.key, s.id, 'upcoming', 2, flights));
  const second = await get(w, s, 'upcoming', reader, { 'if-none-match': '"1"' });
  assert.equal(second.status, 200);
  assert.deepEqual(await open(received.key, s.id, 'upcoming', 2, Buffer.from(await second.arrayBuffer())), flights);
});

test('the relay cannot read, swap, replay or alter a packet', async () => {
  const s = newSpace();
  const sealed = await seal(s.key, s.id, 'upcoming', 3, ['AF1234']);
  await assert.rejects(open(newSpace().key, s.id, 'upcoming', 3, sealed), 'another key');
  await assert.rejects(open(s.key, s.id, 'history', 3, sealed), 'another slot');
  await assert.rejects(open(s.key, s.id, 'upcoming', 4, sealed), 'an old packet under a new revision');
  await assert.rejects(open(s.key, newSpace().id, 'upcoming', 3, sealed), 'another space');
  sealed[20]! ^= 1;
  await assert.rejects(open(s.key, s.id, 'upcoming', 3, sealed), 'a changed byte');
  const size = async (value: unknown) => (await seal(s.key, s.id, 'upcoming', 1, value)).length;
  assert.equal(await size([]), await size(['AF1234', 'BA2']), 'the size does not tell how many flights there are');
});

test('an invitation works once, and the friend can retry when the answer was lost', async () => {
  const s = newSpace();
  const [lea, eve] = [newToken(), newToken()];
  await create(w, s);
  assert.deepEqual(await error(await claim(w, s, lea, newToken())), [404, 'not_found']);
  assert.equal((await claim(w, s, lea)).status, 200);
  assert.equal((await claim(w, s, lea)).status, 200);
  assert.deepEqual(await error(await claim(w, s, eve)), [409, 'invite_used']);
  assert.equal((await get(w, s, 'upcoming', eve)).status, 404);
});

test('two phones racing for one invitation: only one gets in', async () => {
  const s = newSpace();
  await create(w, s);
  const answers = await Promise.all(Array.from({ length: 20 }, () => claim(w, s, newToken())));
  assert.equal(answers.filter((a) => a.status === 200).length, 1);
  assert.equal(answers.filter((a) => a.status === 409).length, 19);
});

test('either side can end it, and the packets are gone at once', async () => {
  for (const by of ['owner', 'reader'] as const) {
    const { s, reader } = await friends(w);
    await put(w, s, 'history', 1, packet());
    await put(w, s, 'upcoming', 1, packet());
    assert.equal((await w.call('DELETE', `/v1/spaces/${s.id}`, { token: by === 'owner' ? s.owner : reader })).status, 204);
    for (const token of [s.owner, reader]) {
      const answer = await w.call('GET', `/v1/spaces/${s.id}`, { token });
      assert.equal(answer.status, 410);
      assert.deepEqual(await answer.json(), { error: 'gone', closedBy: by });
      assert.equal((await w.call('DELETE', `/v1/spaces/${s.id}`, { token })).status, 204, 'asking twice is harmless');
    }
    assert.equal((await get(w, s, 'history', reader)).status, 410);
    assert.equal((await put(w, s, 'upcoming', 2, packet())).status, 410);
    assert.equal((await claim(w, s, newToken())).status, 410);
    assert.equal((await create(w, s)).status, 410, 'a closed space does not come back');
    assert.equal(w.store.stats().bytes, 0);
  }
});

test('ending one friendship leaves the others alone', async () => {
  const [lea, tom] = [await friends(w), await friends(w)];
  await put(w, tom.s, 'upcoming', 1, packet());
  await w.call('DELETE', `/v1/spaces/${lea.s.id}`, { token: lea.s.owner });
  assert.equal((await get(w, tom.s, 'upcoming', tom.reader)).status, 200);
});

test('each side can only do its own part', async () => {
  const { s, reader } = await friends(w);
  await put(w, s, 'upcoming', 1, packet());
  assert.deepEqual(await error(await put(w, s, 'upcoming', 2, packet(), reader)), [403, 'owner_only']);
  assert.deepEqual(await error(await get(w, s, 'upcoming', s.owner)), [403, 'readers_only']);
  assert.deepEqual(await (await w.call('GET', `/v1/spaces/${s.id}`, { token: reader })).json(), { role: 'reader', packets: { history: 0, upcoming: 1 } });
  assert.deepEqual(await (await w.call('GET', `/v1/spaces/${s.id}`, { token: s.owner })).json(), {
    role: 'owner', packets: { history: 0, upcoming: 1 }, reader: await hash(reader), joinedOn: '2026-12-22', inviteExpiresAt: null,
  });
});

test('once used or ended, a link leaves no trace of the time it was made', async () => {
  const unused = newSpace();
  await create(w, unused);
  await friends(w);
  const db = new DatabaseSync(join(w.dataDir, 'relay.db'), { readOnly: true });
  const times = () => (db.prepare('SELECT invite_expires AS at FROM spaces').all() as { at: number }[]).map(({ at }) => at).sort((a, b) => a - b);
  assert.deepEqual(times(), [0, START + INVITE_DAYS * DAY]);
  await w.call('DELETE', `/v1/spaces/${unused.id}`, { token: unused.owner });
  assert.deepEqual(times(), [0, 0]);
  db.close();
});

test('strangers get the same answer whatever they guess', async () => {
  const { s, reader } = await friends(w);
  const other = await friends(w);
  const answers: string[] = [];
  for (const [id, token] of [[s.id, newToken()], [newSpace().id, newToken()], [s.id, other.s.owner], [s.id, other.reader], [s.id, s.invite], [s.id, undefined], [other.s.id, reader]] as const) {
    for (const [method, path] of [['GET', ''], ['DELETE', ''], ['GET', '/packets/upcoming'], ['PUT', '/packets/upcoming']] as const) {
      const answer = await w.call(method, `/v1/spaces/${id}${path}`, { token, ...(method === 'PUT' ? { body: packet(), headers: { 'relay-revision': '9' } } : {}) });
      answers.push(`${answer.status} ${await answer.text()}`);
    }
  }
  assert.deepEqual([...new Set(answers)], ['404 {"error":"not_found"}']);
  assert.equal((await w.call('GET', `/v1/spaces/${s.id}`, { token: reader })).status, 200, 'still there');
});

test('the owner cannot be replaced', async () => {
  const { s } = await friends(w);
  const thief = { ...newSpace(), id: s.id };
  assert.deepEqual(await error(await create(w, thief)), [409, 'conflict']);
  assert.deepEqual(await error(await w.call('PUT', `/v1/spaces/${s.id}`, { token: s.owner, body: { invite: await hash(newToken()) } })), [409, 'conflict']);
  assert.equal((await create(w, s)).status, 200, 'the same request again');
  const own = newSpace();
  assert.equal((await w.call('PUT', `/v1/spaces/${own.id}`, { token: own.owner, body: { invite: await hash(own.owner) } })).status, 400);
});

test('revisions only go up', async () => {
  const { s, reader } = await friends(w);
  assert.equal((await put(w, s, 'upcoming', 5, packet())).status, 204);
  assert.equal((await put(w, s, 'upcoming', 5, packet())).status, 204, 'the same packet again');
  const stale = await put(w, s, 'upcoming', 5, packet(1024, 8));
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { error: 'stale_revision', revision: 5 });
  assert.equal((await put(w, s, 'upcoming', 4, packet())).status, 409);
  for (const bad of ['0', '-1', '1.5', '1e3', '', 'x', '9999999999999999']) assert.equal((await put(w, s, 'upcoming', bad, packet())).status, 400, bad);
  assert.equal((await get(w, s, 'upcoming', reader)).headers.get('relay-revision'), '5');
});

test('sizes are bounded, declared or not', async () => {
  const { s } = await friends(w);
  assert.equal((await put(w, s, 'upcoming', 1, packet(PACKET_LIMIT.upcoming))).status, 204);
  assert.equal((await put(w, s, 'history', 1, packet(PACKET_LIMIT.history))).status, 204);
  assert.equal((await put(w, s, 'upcoming', 2, packet(PACKET_LIMIT.upcoming + 1))).status, 413);
  assert.equal((await put(w, s, 'upcoming', 2, packet(10))).status, 400);
  const chunked = await new Promise<number>((done, fail) => {
    const req = request({ port: w.port, method: 'PUT', path: `/v1/spaces/${s.id}/packets/upcoming`, headers: { authorization: `Bearer ${s.owner}`, 'relay-revision': '2', 'transfer-encoding': 'chunked' } }, (res) => done(res.statusCode!));
    req.on('error', fail);
    req.write(packet(40_000));
    setTimeout(() => req.write(packet(40_000)), 20);
  });
  assert.equal(chunked, 413);
  assert.equal((await w.call('POST', `/v1/spaces/${s.id}/claim`, { body: { invite: 'x'.repeat(2000) } })).status, 413);
  assert.equal((await w.call('PUT', `/v1/spaces/${s.id}/packets/upcoming`, { token: s.owner, body: packet(), headers: { 'relay-revision': '2', 'content-encoding': 'gzip' } })).status, 415);
});

test('malformed input is refused without an error in the log', async () => {
  const { s } = await friends(w);
  for (const body of ['', '[]', 'null', '{', '{"invite":1}', '{"__proto__":{}}', JSON.stringify({ invite: `${s.invite.slice(0, -1)}!`, reader: s.invite })]) {
    const answer = await w.call('POST', `/v1/spaces/${s.id}/claim`, { body: Buffer.from(body) });
    assert.equal(answer.status, 400, body);
  }
  for (const path of ['/v1/spaces', '/v1/spaces/', `/v1/spaces/${s.id}/`, `/v1/spaces/${s.id}?token=x`, `/v1/spaces/${s.id}/packets/other`, '/v1/spaces/..%2f..%2fetc', '/.env', '//', '/v1/spaces/%00']) {
    assert.equal((await w.call('GET', path, { token: s.owner })).status, 404, path);
  }
  // Two spellings of the same bytes must not both work.
  const last = s.id.at(-1)!;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const twin = s.id.slice(0, -1) + alphabet[alphabet.indexOf(last) + 1];
  assert.equal((await w.call('GET', `/v1/spaces/${twin}`, { token: s.owner })).status, 404);
  assert.equal((await w.call('PATCH', `/v1/spaces/${s.id}`, { token: s.owner })).status, 405);
  assert.deepEqual(w.lines, []);
});

test('an unused invitation expires', async () => {
  const s = newSpace();
  await create(w, s);
  await put(w, s, 'upcoming', 1, packet());
  w.clock.now += INVITE_DAYS * DAY;
  assert.equal((await claim(w, s, newToken())).status, 410);
  w.store.cleanup();
  assert.deepEqual(w.store.stats(), { spaces: 0, bytes: 0 });
  assert.deepEqual(await (await w.call('GET', `/v1/spaces/${s.id}`, { token: s.owner })).json(), { error: 'gone', closedBy: 'expired' });
});

test('a space nobody updates, or nobody reads, is erased; then forgotten', async () => {
  for (const silent of ['owner', 'reader'] as const) {
    const { s, reader } = await friends(w);
    await put(w, s, 'upcoming', 1, packet());
    w.clock.now += (IDLE_DAYS - 1) * DAY;
    await w.call('GET', `/v1/spaces/${s.id}`, { token: silent === 'owner' ? reader : s.owner });
    w.store.cleanup();
    assert.equal(w.store.stats().spaces, 1, 'not yet');
    w.clock.now += 2 * DAY;
    w.store.cleanup();
    assert.deepEqual(w.store.stats(), { spaces: 0, bytes: 0 });
    assert.equal((await w.call('GET', `/v1/spaces/${s.id}`, { token: s.owner })).status, 410);
    w.clock.now += (TOMBSTONE_DAYS + 1) * DAY;
    w.store.cleanup();
    assert.equal((await w.call('GET', `/v1/spaces/${s.id}`, { token: s.owner })).status, 404);
  }
});

test('a relay that lost its data gets it back from the owner, and the friend notices nothing', async () => {
  const { s, reader } = await friends(w);
  const known = ((await (await w.call('GET', `/v1/spaces/${s.id}`, { token: s.owner })).json()) as { reader: string }).reader;
  const fresh = await start();
  assert.equal((await get(fresh, s, 'upcoming', reader)).status, 404);
  assert.equal((await fresh.call('PUT', `/v1/spaces/${s.id}`, { token: s.owner, body: { reader: known } })).status, 201);
  await put(fresh, s, 'upcoming', 8, packet());
  assert.equal((await get(fresh, s, 'upcoming', reader)).status, 200);
  assert.equal((await claim(fresh, s, newToken())).status, 404, 'the old invitation stays dead');
});

test('the disk holds no secret, no address, and nothing of a closed space', async () => {
  const { s, reader } = await friends(w);
  const marker = Buffer.concat([Buffer.from('MARKER-OF-THE-PACKET'), packet(5000)]);
  await put(w, s, 'history', 1, marker);
  const disk = () => Buffer.concat(readdirSync(w.dataDir).map((name) => readFileSync(join(w.dataDir, name))));
  assert.ok(disk().includes('MARKER-OF-THE-PACKET'), 'the test looks at the right place');
  for (const value of [s.owner, s.invite, s.key, reader]) {
    assert.ok(!disk().includes(value) && !disk().includes(Buffer.from(value, 'base64url')));
  }
  assert.ok(disk().includes(createHash('sha256').update(Buffer.from(reader, 'base64url')).digest()));
  assert.ok(!disk().includes('127.0.0.1'));
  await w.call('DELETE', `/v1/spaces/${s.id}`, { token: reader });
  assert.ok(!disk().includes('MARKER-OF-THE-PACKET'));
  assert.equal(statSync(w.dataDir).mode & 0o077, 0);
});

test('the relay stays within its size', async () => {
  const small = await start({}, { maxStorage: 100_000, maxSpaces: 2 });
  const { s, reader } = await friends(small);
  assert.equal((await put(small, s, 'history', 1, packet(90_000))).status, 204);
  assert.deepEqual(await error(await put(small, s, 'upcoming', 1, packet(20_000))), [507, 'relay_full']);
  assert.equal((await put(small, s, 'history', 2, packet(90_000))).status, 204, 'an update that does not grow still works');
  assert.equal((await get(small, s, 'history', reader)).status, 200);
  await create(small, newSpace());
  assert.deepEqual(await error(await create(small, newSpace())), [507, 'relay_full']);
});

test('one visitor cannot flood the relay, and does not block the next', async () => {
  const world = await start({ RELAY_CLIENT_IP_HEADER: 'CF-Connecting-IP' });
  const from = (ip: string) => world.call('GET', '/share/', { headers: { 'cf-connecting-ip': ip } });
  for (let i = 0; i < LIMITS.requestsPerMinute; i++) assert.equal((await from('2001:db8:1:2::1')).status, 200);
  const refused = await from('2001:db8:1:2:ffff::9');
  assert.equal(refused.status, 429, 'same network');
  assert.ok(Number(refused.headers.get('retry-after')) > 0);
  assert.equal((await from('2001:db8:1:3::1')).status, 200);
  assert.equal((await from('192.0.2.1')).status, 200);
  world.clock.now += 60_000;
  assert.equal((await from('2001:db8:1:2::1')).status, 200);
});

test('uploads are counted before they arrive, declared or not', async () => {
  const { s } = await friends(w);
  const full = packet(PACKET_LIMIT.history);
  const times = LIMITS.bytesPerHour / PACKET_LIMIT.history;
  for (let i = 1; i < times; i++) assert.equal((await put(w, s, 'history', i, full)).status, 204);
  assert.equal((await put(w, s, 'upcoming', 1, packet(1024))).status, 204);
  assert.deepEqual(await error(await put(w, s, 'history', times, full)), [429, 'slow_down']);
  assert.equal((await put(w, s, 'upcoming', 2, packet(1024))).status, 204, 'what still fits is accepted');
  w.clock.now += 3_600_000;
  assert.equal((await put(w, s, 'history', times, full)).status, 204);
});

test('the health check answers only to the machine itself', async (t) => {
  const outside = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
  if (!outside) return t.skip('no network');
  const store = new Store({ ...readConfig({ RELAY_DATA_DIR: join(w.dataDir, 'other') }) });
  const { server } = createRelay(readConfig(), store);
  await new Promise<void>((done) => server.listen(0, '0.0.0.0', done));
  const { port } = server.address() as AddressInfo;
  const status = async (host: string) => (await fetch(`http://${host}:${port}/healthz`)).status;
  assert.deepEqual([await status('127.0.0.1'), await status(outside)], [200, 404]);
  server.closeAllConnections();
  server.close();
  store.shut();
});

test('behind a proxy, a request that did not come through it is refused', async () => {
  const world = await start({ RELAY_CLIENT_IP_HEADER: 'cf-connecting-ip' });
  assert.deepEqual(await error(await world.call('GET', '/share/')), [400, 'proxy_required']);
  assert.equal((await world.call('GET', '/share/', { headers: { 'cf-connecting-ip': 'not an address' } })).status, 400);
  assert.equal((await world.call('GET', '/healthz')).status, 200);
  const spoof = await w.call('GET', '/share/', { headers: { 'cf-connecting-ip': 'nonsense' } });
  assert.equal(spoof.status, 200, 'without the setting, the header means nothing');
});

/** The scripts of a page, as the browser would hash them. */
const scripts = (html: string) => [...html.matchAll(/<script>([^]*?)<\/script>/g)].map((match) => match[1]!);

test('the invitation page runs only its own script and leaks nothing', async () => {
  const world = await start({ RELAY_APPLE_APP_IDS: 'ABCDE12345.com.example.app' });
  const page = await world.call('GET', '/share/');
  const html = await page.text();
  assert.doesNotMatch(html, /\son\w+=|https?:\/\/|src=/i);
  assert.equal(html.match(/<script/gi)?.length, 1);
  const allowed = createHash('sha256').update(scripts(html)[0]!).digest('base64');
  assert.equal(
    page.headers.get('content-security-policy'),
    `default-src 'none'; script-src 'sha256-${allowed}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  );
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('access-control-allow-origin'), null);
  assert.deepEqual(await (await world.call('GET', '/.well-known/apple-app-site-association')).json(), {
    applinks: { details: [{ appIDs: ['ABCDE12345.com.example.app'], components: [{ '/': '/share' }, { '/': '/share/' }] }] },
  });
  assert.equal((await w.call('GET', '/.well-known/apple-app-site-association')).status, 404);
});

test('the button of the page hands a complete link to the app, and only then', async () => {
  const html = await (await w.call('GET', '/share/')).text();
  assert.equal(html.match(/<a class="open" hidden>/g)?.length, 2, 'hidden until the script has found a link');
  const invitation = new URL(link('https://relay.example.com:8443', newSpace()));
  const button = { hidden: true, href: '', removeAttribute: () => void (button.href = '') };
  const location = { host: invitation.host, hash: '' };
  let changed = () => {};
  runInNewContext(scripts(html)[0]!, {
    location,
    document: { querySelectorAll: (selector: string) => (assert.equal(selector, '.open'), [button]) },
    addEventListener: (name: string, listener: () => void) => (assert.equal(name, 'hashchange'), (changed = listener)),
  });
  const shown = (hash: string) => {
    location.hash = hash;
    changed();
    return button.hidden ? (assert.equal(button.href, ''), null) : button.href;
  };
  assert.equal(shown(''), null);
  assert.equal(shown(invitation.hash), invitation.href.replace('https://', 'planar://'), 'pasted while the page is open');
  for (const damaged of [invitation.hash.slice(0, -1), `${invitation.hash}x`, invitation.hash.replace('#1.', '#2.'), '#']) assert.equal(shown(damaged), null, damaged);
});

test('the privacy policy is linked only when whoever runs the relay gives one', async () => {
  const world = await start({ RELAY_PRIVACY_URL: 'https://example.com/privacy?a=1&b="><script>' });
  const html = await (await world.call('GET', '/share/')).text();
  assert.match(html, /<a href="https:\/\/example\.com\/privacy\?a=1&amp;b=%22%3E%3Cscript%3E" rel="noreferrer">/);
  assert.equal(html.match(/<script/gi)?.length, 1);
});

test('settings that make no sense stop the relay', () => {
  for (const env of [{ PORT: '0' }, { PORT: 'x' }, { RELAY_MAX_STORAGE_MB: '-1' }, { RELAY_CLIENT_IP_HEADER: 'a b' }, { RELAY_APPLE_APP_IDS: 'app' }, { RELAY_PRIVACY_URL: 'http://example.com' }, { RELAY_PRIVACY_URL: 'javascript:alert(1)' }]) assert.throws(() => readConfig(env));
});
