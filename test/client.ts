/** Reference client: docs/protocol.md in code. The apps do the same with expo-crypto. */
import { webcrypto } from 'node:crypto';

export type Slot = 'history' | 'upcoming';
const BLOCK: Record<Slot, number> = { history: 8192, upcoming: 1024 };

const bytes = (n: number) => webcrypto.getRandomValues(new Uint8Array(n));
export const text = (value: Uint8Array) => Buffer.from(value).toString('base64url');
export const hash = async (value: string) => text(new Uint8Array(await webcrypto.subtle.digest('SHA-256', Buffer.from(value, 'base64url'))));

export interface OwnerSide {
  id: string;
  owner: string;
  invite: string;
  key: string;
}
export const newSpace = (): OwnerSide => ({ id: text(bytes(16)), owner: text(bytes(32)), invite: text(bytes(32)), key: text(bytes(32)) });
export const newToken = () => text(bytes(32));

export const link = (base: string, s: OwnerSide) => `${base}/share/#1.${s.id}.${s.invite}.${s.key}`;
export function parseLink(url: string): { id: string; invite: string; key: string } | null {
  const match = /^[^#]*\/share\/#1\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/.exec(url);
  return match ? { id: match[1]!, invite: match[2]!, key: match[3]! } : null;
}

const aad = (id: string, slot: Slot, revision: number) => Buffer.from(`planar-relay/1|${id}|${slot}|${revision}`);
const aes = (key: string, use: 'encrypt' | 'decrypt') => webcrypto.subtle.importKey('raw', Buffer.from(key, 'base64url'), 'AES-GCM', false, [use]);

export async function seal(key: string, id: string, slot: Slot, revision: number, value: unknown): Promise<Buffer> {
  const json = Buffer.from(JSON.stringify(value));
  const plain = Buffer.alloc(Math.ceil((4 + json.length) / BLOCK[slot]) * BLOCK[slot]);
  plain.writeUInt32BE(json.length);
  json.copy(plain, 4);
  const iv = bytes(12);
  const sealed = await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(id, slot, revision) }, await aes(key, 'encrypt'), plain);
  return Buffer.concat([iv, Buffer.from(sealed)]);
}

export async function open(key: string, id: string, slot: Slot, revision: number, packet: Buffer): Promise<unknown> {
  const plain = Buffer.from(
    await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: packet.subarray(0, 12), additionalData: aad(id, slot, revision) }, await aes(key, 'decrypt'), packet.subarray(12)),
  );
  const length = plain.readUInt32BE();
  if (length > plain.length - 4) throw new Error('damaged packet');
  return JSON.parse(plain.subarray(4, 4 + length).toString('utf8'));
}
