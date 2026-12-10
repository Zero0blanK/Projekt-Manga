import type { DatabaseSync, StatementSync } from 'node:sqlite';

const compiled = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

/**
 * `db.prepare(sql)`, compiled once per connection. Copying a title writes each of its
 * chapters with the same few statements, and compiling them every time took about as long
 * as running them, in the main process.
 */
export function cachedStatement(db: DatabaseSync, sql: string): StatementSync {
  let statements = compiled.get(db);
  if (!statements) compiled.set(db, (statements = new Map()));
  let statement = statements.get(sql);
  if (!statement) statements.set(sql, (statement = db.prepare(sql)));
  return statement;
}
