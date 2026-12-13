import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from '../core.ts';

export const randomSecret = () => randomBytes(32).toString('base64url');
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const csrfFor = (session: string) => digest(`csrf:${session}`);

const params = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export function derive(password: string, salt: string): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  scrypt(password, salt, 32, params, (error, key) => error ? reject(error) : resolve(key));
  return promise;
}

export function matches(value: Buffer, stored: Uint8Array) {
  return stored.length === value.length && timingSafeEqual(value, stored);
}

// Environment passwords bootstrap missing roles only. A subsequent password change
// must survive restarts even if the original environment still exists.
export function bootstrapPasswords(db: DatabaseSync, config: Config) {
  for (const [role, password] of [['admin', config.adminPassword], ['viewer', config.viewPassword]] as const) {
    if (!password || db.prepare('SELECT 1 FROM passwords WHERE role=?').get(role)) continue;
    const salt = randomSecret();
    const hash = scryptSync(password, salt, 32, params);
    db.prepare('INSERT OR IGNORE INTO passwords(role, salt, hash) VALUES (?, ?, ?)').run(role, salt, hash);
  }
}
