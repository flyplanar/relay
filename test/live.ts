// Used by container.sh: shares flights through a running relay, then reads them after a restart.
import assert from 'node:assert/strict';
import { hash, newSpace, newToken, open, seal, type OwnerSide } from './client.ts';

const base = process.env.RELAY!;
const call = (method: string, path: string, token: string | null, body?: string | Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) =>
  fetch(base + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, ...(body ? { body } : {}) });

if (process.argv[2] === 'write') {
  const s = newSpace();
  const reader = newToken();
  assert.equal((await call('PUT', `/v1/spaces/${s.id}`, s.owner, JSON.stringify({ invite: await hash(s.invite) }))).status, 201);
  const packet = new Uint8Array(await seal(s.key, s.id, 'history', 1, ['AF1234']));
  assert.equal((await call('PUT', `/v1/spaces/${s.id}/packets/history`, s.owner, packet, { 'relay-revision': '1' })).status, 204);
  assert.equal((await call('POST', `/v1/spaces/${s.id}/claim`, null, JSON.stringify({ invite: s.invite, reader: await hash(reader) }))).status, 200);
  console.log(JSON.stringify({ s, reader }));
} else {
  let input = '';
  for await (const part of process.stdin) input += part;
  const { s, reader } = JSON.parse(input) as { s: OwnerSide; reader: string };
  const answer = await call('GET', `/v1/spaces/${s.id}/packets/history`, reader);
  assert.deepEqual(await open(s.key, s.id, 'history', 1, Buffer.from(await answer.arrayBuffer())), ['AF1234']);
  assert.equal((await call('DELETE', `/v1/spaces/${s.id}`, reader)).status, 204);
  assert.equal((await call('GET', `/v1/spaces/${s.id}/packets/history`, reader)).status, 410);
}
