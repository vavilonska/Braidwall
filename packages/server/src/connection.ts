import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function connect(directory: string): DatabaseSync {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, 'braidwall.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout=1500; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;');
    if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal' ||
        db.prepare('PRAGMA foreign_keys').get()?.foreign_keys !== 1) {
      throw new Error('Database requires WAL and foreign key enforcement');
    }
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}
