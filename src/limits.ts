import { createHmac, randomBytes } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';

const MAX_KEYS = 20_000;

/** Fixed-window budget, in memory only. The number of keys is bounded. */
export class Budget {
  private readonly max: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly counters = new Map<string, { startedAt: number; used: number }>();

  constructor(max: number, windowMs: number, now: () => number = Date.now) {
    this.max = max;
    this.windowMs = windowMs;
    this.now = now;
  }

  private current(key: string) {
    const entry = this.counters.get(key);
    if (entry && this.now() - entry.startedAt < this.windowMs) return entry;
    this.counters.delete(key);
    return null;
  }

  /** Seconds to wait before `amount` fits, or 0 when it does. */
  wait(key: string, amount = 1): number {
    const entry = this.current(key);
    if (!entry || entry.used + amount <= this.max) return 0;
    return Math.max(1, Math.ceil((entry.startedAt + this.windowMs - this.now()) / 1000));
  }

  spend(key: string, amount = 1): void {
    const entry = this.current(key);
    if (entry) {
      entry.used += amount;
      return;
    }
    if (this.counters.size >= MAX_KEYS) this.prune();
    this.counters.set(key, { startedAt: this.now(), used: amount });
  }

  private prune(): void {
    for (const key of [...this.counters.keys()]) this.current(key);
    // Still full: a flood of addresses. Forget the oldest half.
    if (this.counters.size >= MAX_KEYS) for (const key of [...this.counters.keys()].slice(0, MAX_KEYS / 2)) this.counters.delete(key);
  }
}

/** Memory held by request bodies being received, in total and per visitor. */
export class BodyMemory {
  private readonly max: number;
  private readonly maxEach: number;
  private used = 0;
  private readonly visitors = new Map<string, number>();
  constructor(max: number, maxEach: number) {
    this.max = max;
    this.maxEach = maxEach;
  }

  /** Reserves room and returns how to give it back, or null when there is none left. */
  reserve(key: string, bytes: number): (() => void) | null {
    const own = this.visitors.get(key) ?? 0;
    if (this.used + bytes > this.max || own + bytes > this.maxEach) return null;
    this.used += bytes;
    this.visitors.set(key, own + bytes);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.used -= bytes;
      const left = this.visitors.get(key)! - bytes;
      if (left > 0) this.visitors.set(key, left);
      else this.visitors.delete(key);
    };
  }
}

const bootKey = randomBytes(32);

/**
 * Turns an address into a key for the budgets, or null when it is not one. An IPv6 customer owns a
 * whole /64, so it counts as one visitor. Keyed with a secret that dies with the process: even a
 * memory dump taken later does not list who came.
 */
export function visitorKey(address: string | undefined): string | null {
  if (!address) return null;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  const ip = mapped ?? address;
  let network: string;
  if (isIPv4(ip)) network = ip;
  else if (isIPv6(ip)) {
    // The URL parser writes every IPv6 address the same way.
    const text = new URL(`http://[${ip.split('%')[0]}]/`).hostname.slice(1, -1);
    const [head = '', tail] = text.split('::');
    const left = head ? head.split(':') : [];
    const right = tail ? tail.split(':') : [];
    const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
    network = groups.slice(0, 4).join(':');
  } else return null;
  return createHmac('sha256', bootKey).update(network).digest('base64url');
}
