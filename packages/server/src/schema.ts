import type { DatabaseSync } from 'node:sqlite';

// sqlite_schema retains the declarations (including CHECKs, partial indexes
// and trigger bodies) that table_info omits. Ignore whitespace and identifier
// case, but never change quoted values or merge adjacent tokens.
function normalized(sql: string) {
  return sql.match(/'(?:''|[^'])*'|\w+|\S/g)!.map(token => token.startsWith("'") ? token : token.toLowerCase())
    .join(' ').replace('check ( profile_version > = 1 )', 'check ( profile_version > 0 )');
}

// Statements here are the application's fixed, unquoted CREATE declarations.
// Existing versions must match; IF NOT EXISTS would silently accept collisions.
export function ensureObjects(db: DatabaseSync, create: boolean, statements: readonly string[]) {
  const lookup = create ? undefined : db.prepare('SELECT sql FROM sqlite_schema WHERE type=? AND name=?');
  for (const sql of statements) {
    if (!lookup) {
      db.exec(sql);
      continue;
    }
    const [, type, name] = /^CREATE (?:UNIQUE )?(TABLE|INDEX|TRIGGER) (\w+)/.exec(sql)!;
    const actual = lookup.get(type.toLowerCase(), name)?.sql;
    if (typeof actual !== 'string' || normalized(actual) !== normalized(sql)) {
      throw new Error(`Incompatible database schema: ${name}`);
    }
  }
}
