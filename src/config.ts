import { resolve } from 'node:path';

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  /**
   * Header in which the proxy gives the visitor's address, such as `cf-connecting-ip`.
   * When set, a request without it is refused: it did not come through the proxy.
   */
  clientIpHeader: string | null;
  /** Encrypted packets kept in total, in bytes. */
  maxStorage: number;
  maxSpaces: number;
  /** `TEAMID.bundle.id` of the apps that open invitation links. */
  appleAppIds: string[];
  /** Privacy policy of whoever runs this relay, linked from the invitation page. */
  privacyUrl: string | null;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const integer = (name: string, fallback: number, min: number, max: number) => {
    const value = Number(env[name]?.trim() || fallback);
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
    return value;
  };
  const header = env.RELAY_CLIENT_IP_HEADER?.trim().toLowerCase() || null;
  if (header && !/^[a-z][a-z0-9-]*$/.test(header)) throw new Error('RELAY_CLIENT_IP_HEADER must be a header name');
  const appleAppIds = (env.RELAY_APPLE_APP_IDS ?? '').split(',').map((id) => id.trim()).filter(Boolean);
  if (appleAppIds.some((id) => !/^[A-Z0-9]{10}\.[A-Za-z0-9.-]+$/.test(id))) throw new Error('RELAY_APPLE_APP_IDS must look like TEAMID1234.com.example.app');
  const privacyUrl = env.RELAY_PRIVACY_URL?.trim() || null;
  if (privacyUrl && (!URL.canParse(privacyUrl) || new URL(privacyUrl).protocol !== 'https:')) throw new Error('RELAY_PRIVACY_URL must be an https address');
  return {
    host: env.HOST?.trim() || '0.0.0.0',
    port: integer('PORT', 8080, 1, 65_535),
    dataDir: resolve(env.RELAY_DATA_DIR?.trim() || './data'),
    clientIpHeader: header,
    maxStorage: integer('RELAY_MAX_STORAGE_MB', 1024, 1, 1_048_576) * 1_048_576,
    maxSpaces: integer('RELAY_MAX_SPACES', 20_000, 1, 10_000_000),
    appleAppIds,
    privacyUrl: privacyUrl && new URL(privacyUrl).href,
  };
}
