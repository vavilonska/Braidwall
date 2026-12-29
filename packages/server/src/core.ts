import type { DatabaseSync } from 'node:sqlite';
import type { Identity } from '@braidwall/shared';
import type { RateLimiter } from './auth/rate-limit.ts';

export type Principal = Identity & { key: string; sessionId?: string; grantId?: string; displayName?: string };
export type Env = { Variables: { principal: Principal; body: Record<string, unknown>; bodyLimit?: number } };
export type Config = {
  publicUrl: string; host: string; port: number; open: boolean; trustProxy: boolean;
  adminPassword?: string; viewPassword?: string; dataDir: string;
  indexerUrl?: string; indexerKey?: string;
};
export interface Hub {
  publish(projectId: string, boardVersion: number): void;
  publishActivity(activityVersion: number): void;
  revoke(sessionIds: string[]): void;
  revokeRole(role: Identity['role']): void;
  close(): void;
}
export type Services = { db: DatabaseSync; config: Config; hub: Hub; limit: RateLimiter };

export class RequestError extends Error {
  status: number;
  conflicts?: string[];
  readonly reason?: string;
  constructor(status: number, message: string, conflicts?: string[], reason?: string) {
    super(message);
    this.status = status;
    this.conflicts = conflicts;
    this.reason = reason;
  }
}
export function fail(status: number, message: string, conflicts?: string[]): never {
  throw new RequestError(status, message, conflicts);
}

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    if (result instanceof Promise) throw new TypeError('Write transactions must be synchronous');
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
