import { timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type Slot = 'history' | 'upcoming';
export type Role = 'owner' | 'reader';
export type ClosedBy = Role | 'expired';

const DAY = 86_400_000;
export const INVITE_DAYS = 7;
/** A space is deleted when its owner or its reader has not come back for this long. */
export const IDLE_DAYS = 365;
/** How long the relay can still say "this was closed" once the packets are gone. */
export const TOMBSTONE_DAYS = 60;

export interface Space {
  id: Buffer;
  /** SHA-256 of the secrets. The secrets themselves are never stored. */
  owner: Buffer;
  invite: Buffer | null;
  reader: Buffer | null;
  inviteExpires: number;
  claimedDay: number | null;
  closedBy: ClosedBy | null;
}

interface Row {
  id: Uint8Array;
  owner: Uint8Array;
  invite: Uint8Array | null;
  reader: Uint8Array | null;
  invite_expires: number;
  claimed_day: number | null;
  owner_day: number;
  reader_day: number | null;
  closed_by: ClosedBy | null;
}

const same = (a: Uint8Array | null, b: Uint8Array) => a !== null && a.length === b.length && timingSafeEqual(a, b);

export class Store {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly maxStorage: number;
  private readonly maxSpaces: number;
  private bytes: number;

  constructor(options: { dataDir: string; maxStorage: number; maxSpaces: number; now?: () => number }) {
    this.now = options.now ?? Date.now;
    this.maxStorage = options.maxStorage;
    this.maxSpaces = options.maxSpaces;
    mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(options.dataDir, 'relay.db'));
    // secure_delete overwrites what is deleted. Days, not times, are kept: nobody needs more.
    this.db.exec(`
      PRAGMA auto_vacuum = INCREMENTAL;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      PRAGMA secure_delete = ON;
      PRAGMA trusted_schema = OFF;
      CREATE TABLE IF NOT EXISTS spaces (
        id BLOB PRIMARY KEY,
        owner BLOB NOT NULL,
        invite BLOB,
        reader BLOB,
        invite_expires INTEGER NOT NULL,
        claimed_day INTEGER,
        owner_day INTEGER NOT NULL,
        reader_day INTEGER,
        closed_by TEXT,
        closed_day INTEGER
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS packets (
        space BLOB NOT NULL REFERENCES spaces (id) ON DELETE CASCADE,
        slot TEXT NOT NULL CHECK (slot IN ('history', 'upcoming')),
        revision INTEGER NOT NULL,
        body BLOB NOT NULL,
        UNIQUE (space, slot)
      ) STRICT;
    `);
    this.bytes = this.sum();
  }

  private sum(): number {
    return (this.db.prepare('SELECT coalesce(sum(length(body)), 0) AS n FROM packets').get() as { n: number }).n;
  }

  private today(): number {
    return Math.floor(this.now() / DAY);
  }

  private row(id: Buffer): Row | undefined {
    return this.db.prepare('SELECT * FROM spaces WHERE id = ?').get(id) as unknown as Row | undefined;
  }

  private space(row: Row): Space {
    return {
      id: Buffer.from(row.id),
      owner: Buffer.from(row.owner),
      invite: row.invite && Buffer.from(row.invite),
      reader: row.reader && Buffer.from(row.reader),
      inviteExpires: row.invite_expires,
      claimedDay: row.claimed_day,
      closedBy: row.closed_by,
    };
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Finds a space for the holder of one of its two tokens, and notes the day they came. */
  open(id: Buffer, tokenHash: Buffer): { space: Space; role: Role } | null {
    const row = this.row(id);
    if (!row) return null;
    const role: Role | null = same(row.owner, tokenHash) ? 'owner' : same(row.reader, tokenHash) ? 'reader' : null;
    if (!role) return null;
    const today = this.today();
    if (!row.closed_by) {
      if (role === 'owner' && row.owner_day !== today) this.db.prepare('UPDATE spaces SET owner_day = ? WHERE id = ?').run(today, id);
      if (role === 'reader' && row.reader_day !== today) this.db.prepare('UPDATE spaces SET reader_day = ? WHERE id = ?').run(today, id);
    }
    return { space: this.space(row), role };
  }

  /** `reader` instead of `invite` puts back a space the relay lost, for a friend who already joined. */
  create(id: Buffer, owner: Buffer, first: { invite: Buffer } | { reader: Buffer }): 'created' | 'exists' | 'closed' | 'conflict' | 'full' {
    return this.transaction(() => {
      const invite = 'invite' in first ? first.invite : null;
      const reader = 'reader' in first ? first.reader : null;
      const row = this.row(id);
      if (row) {
        if (!same(row.owner, owner)) return 'conflict';
        if (row.closed_by) return 'closed';
        return (invite && same(row.invite, invite)) || (reader && same(row.reader, reader)) ? 'exists' : 'conflict';
      }
      const { n } = this.db.prepare('SELECT count(*) AS n FROM spaces').get() as { n: number };
      if (n >= this.maxSpaces) return 'full';
      const today = this.today();
      this.db
        .prepare('INSERT INTO spaces (id, owner, invite, reader, invite_expires, claimed_day, owner_day, reader_day) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, owner, invite, reader, reader ? 0 : this.now() + INVITE_DAYS * DAY, reader ? today : null, today, reader ? today : null);
      return 'created';
    });
  }

  /** The first reader to come with the invitation keeps the space. Asking again with the same token is harmless. */
  claim(id: Buffer, inviteHash: Buffer, reader: Buffer): 'claimed' | 'unknown' | 'used' | 'closed' {
    return this.transaction(() => {
      const row = this.row(id);
      if (!row || !same(row.invite, inviteHash)) return 'unknown';
      if (row.closed_by) return 'closed';
      if (row.reader) return same(row.reader, reader) ? 'claimed' : 'used';
      if (row.invite_expires <= this.now()) return 'closed';
      // One token must never open both sides.
      if (same(row.owner, reader)) return 'unknown';
      const today = this.today();
      // The link has served: its expiry would tell when, to the millisecond, it was made.
      this.db.prepare('UPDATE spaces SET reader = ?, claimed_day = ?, reader_day = ?, invite_expires = 0 WHERE id = ?').run(reader, today, today, id);
      return 'claimed';
    });
  }

  revisions(id: Buffer): Record<Slot, number> {
    const result: Record<Slot, number> = { history: 0, upcoming: 0 };
    for (const row of this.db.prepare('SELECT slot, revision FROM packets WHERE space = ?').all(id) as { slot: Slot; revision: number }[]) {
      result[row.slot] = row.revision;
    }
    return result;
  }

  /** Replaces the packet. An older or different packet under a known revision is refused. */
  write(id: Buffer, slot: Slot, revision: number, body: Buffer): 'written' | 'stale' | 'full' | 'closed' {
    return this.transaction(() => {
      // The space was checked before the body arrived: it may have been closed since.
      const row = this.row(id);
      if (!row || row.closed_by) return 'closed';
      const old = this.db.prepare('SELECT revision, body FROM packets WHERE space = ? AND slot = ?').get(id, slot) as
        | { revision: number; body: Uint8Array }
        | undefined;
      if (old && old.revision >= revision) return old.revision === revision && body.equals(old.body) ? 'written' : 'stale';
      const growth = body.length - (old?.body.length ?? 0);
      if (growth > 0 && this.bytes + growth > this.maxStorage) return 'full';
      this.db
        .prepare('INSERT INTO packets (space, slot, revision, body) VALUES (?, ?, ?, ?) ON CONFLICT (space, slot) DO UPDATE SET revision = excluded.revision, body = excluded.body')
        .run(id, slot, revision, body);
      this.bytes += growth;
      return 'written';
    });
  }

  read(id: Buffer, slot: Slot): { revision: number; body: Buffer } | null {
    const row = this.db.prepare('SELECT revision, body FROM packets WHERE space = ? AND slot = ?').get(id, slot) as
      | { revision: number; body: Uint8Array }
      | undefined;
    return row ? { revision: row.revision, body: Buffer.from(row.body) } : null;
  }

  /** Erases the packets at once. The rest of the row stays for a while, so the other side can be told. */
  close(id: Buffer, by: ClosedBy): void {
    this.transaction(() => this.erase(id, by));
    this.flush();
  }

  private erase(id: Uint8Array, by: ClosedBy): void {
    const { n } = this.db.prepare('SELECT coalesce(sum(length(body)), 0) AS n FROM packets WHERE space = ?').get(id) as { n: number };
    this.db.prepare('DELETE FROM packets WHERE space = ?').run(id);
    this.db.prepare('UPDATE spaces SET closed_by = ?, closed_day = ?, invite_expires = 0 WHERE id = ? AND closed_by IS NULL').run(by, this.today(), id);
    this.bytes -= n;
  }

  /** Empties the write-ahead log, which would otherwise keep a copy of deleted packets. */
  private flush(): void {
    this.db.exec('PRAGMA incremental_vacuum; PRAGMA wal_checkpoint(TRUNCATE);');
  }

  cleanup(): void {
    const today = this.today();
    this.transaction(() => {
      const idle = this.db
        .prepare(
          `SELECT id FROM spaces WHERE closed_by IS NULL AND (
            (reader IS NULL AND invite_expires <= ?) OR owner_day < ? OR reader_day < ?)`,
        )
        .all(this.now(), today - IDLE_DAYS, today - IDLE_DAYS) as { id: Uint8Array }[];
      for (const { id } of idle) this.erase(id, 'expired');
      this.db.prepare('DELETE FROM spaces WHERE closed_day < ?').run(today - TOMBSTONE_DAYS);
    });
    this.bytes = this.sum();
    this.flush();
  }

  /** Throws when the database does not answer. */
  ping(): void {
    this.db.prepare('SELECT 1').get();
  }

  stats(): { spaces: number; bytes: number } {
    const { n } = this.db.prepare('SELECT count(*) AS n FROM spaces WHERE closed_by IS NULL').get() as { n: number };
    return { spaces: n, bytes: this.bytes };
  }

  shut(): void {
    this.flush();
    this.db.close();
  }
}
