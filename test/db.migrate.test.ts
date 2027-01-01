import { readdirSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { silentLogger } from './helpers.js';
import { runMigrations } from '../src/db/migrate.js';

const FILES = readdirSync('migrations').filter((f) => f.endsWith('.sql')).sort();
const log = silentLogger();

// Remembers which migrations are recorded, committing or dropping them with the transaction.
function fakeDb(applied: string[], failOn?: string) {
  const ran: string[] = [];
  let open: string[] = [];
  const client = {
    query: vi.fn(async (sql: string, params?: string[]) => {
      if (sql === 'BEGIN' || sql === 'ROLLBACK') open = [];
      else if (sql === 'COMMIT') applied.push(...open);
      else if (sql.startsWith('INSERT INTO _migrations')) {
        if (params![0] === failOn) throw new Error('bad migration');
        open.push(params![0]!);
        ran.push(params![0]!);
      }
    }),
    release: vi.fn(),
  };
  const pool = {
    query: async (_sql: string, params?: string[]) => ({ rowCount: params && applied.includes(params[0]!) ? 1 : 0 }),
    connect: vi.fn(async () => client),
  };
  return { pool: pool as unknown as Pool, client, connect: pool.connect, applied, ran };
}

describe('runMigrations', () => {
  it('applies every migration in name order, and nothing the second time', async () => {
    const db = fakeDb([]);
    await runMigrations(db.pool, log);
    expect(db.ran).toEqual(FILES);
    await runMigrations(db.pool, log);
    expect(db.ran).toEqual(FILES);
  });

  it('applies only what is new', async () => {
    const db = fakeDb(FILES.slice(0, -1));
    await runMigrations(db.pool, log);
    expect(db.ran).toEqual(FILES.slice(-1));
  });

  it('a failing migration is rolled back, stops the run and returns its connection', async () => {
    const db = fakeDb([], FILES[1]);
    await expect(runMigrations(db.pool, log)).rejects.toThrow('bad migration');
    expect(db.applied).toEqual(FILES.slice(0, 1));
    expect(db.client.release).toHaveBeenCalledTimes(db.connect.mock.calls.length);
  });
});
