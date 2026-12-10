/**
 * What one agent turn changed, row by row, so the whole turn can be undone.
 *
 * Snapshots are the row as SQLite stores it, so undo needs no per-table code: a created row is
 * deleted, an updated row gets its old values back, a deleted row is inserted again.
 */
import { desc, eq, getTableName, sql } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { type Db, type RawRow, rawRow } from "./db.js";
import { changes } from "./schema.js";
import { DomainError } from "./tools.js";

export interface ChangeLog {
  /** Run `fn`, which may create, change or delete the row `id` of `table`, and record what it did. */
  track<T>(table: SQLiteTable, id: number, fn: () => T): T;
  /** Record a row that was just inserted. */
  created(table: SQLiteTable, id: number): void;
}

/** For callers with nothing to undo (the web app's own edits, MCP). */
export const noChanges: ChangeLog = {
  track: (_table, _id, fn) => fn(),
  created: () => {},
};

function same(a: RawRow | null, b: RawRow | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function turnChanges(db: Db, turnId: number): ChangeLog {
  const record = (table: string, id: number, before: RawRow | null, after: RawRow | null) => {
    if (same(before, after)) return;
    const action = before === null ? "create" : after === null ? "delete" : "update";
    db.insert(changes).values({ turnId, table, action, rowId: id, before, after }).run();
  };
  return {
    track(table, id, fn) {
      const name = getTableName(table);
      const before = rawRow(db, name, id);
      const result = fn();
      record(name, id, before, rawRow(db, name, id));
      return result;
    },
    created(table, id) {
      const name = getTableName(table);
      record(name, id, null, rawRow(db, name, id));
    },
  };
}

/** A snapshot value as SQLite takes it. Raw rows only hold these already; imported snapshots may not. */
function bindable(value: unknown): unknown {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  return value;
}

function restore(db: Db, table: string, id: number, snapshot: RawRow): void {
  const row = Object.fromEntries(Object.entries(snapshot).map(([k, v]) => [k, bindable(v)]));
  const t = sql.identifier(table);
  const columns = Object.keys(row).filter((c) => c !== "id");
  if (rawRow(db, table, id)) {
    const sets = sql.join(
      columns.map((c) => sql`${sql.identifier(c)} = ${row[c]}`),
      sql`, `,
    );
    db.run(sql`update ${t} set ${sets} where id = ${id}`);
  } else {
    const names = sql.join(
      ["id", ...columns].map((c) => sql.identifier(c)),
      sql`, `,
    );
    const values = sql.join(
      [id, ...columns.map((c) => row[c])].map((v) => sql`${v}`),
      sql`, `,
    );
    db.run(sql`insert into ${t} (${names}) values (${values})`);
  }
}

/**
 * Whether the row at this id is still the row the turn left, as opposed to another row that took
 * its id after it was deleted. Later edits to the same row don't count: undo puts it back as the
 * turn found it. A row that now has another owner (`user_id`) or another creation time is another
 * row; so is a row at the id of one the turn deleted.
 */
function sameRow(current: RawRow | null, after: RawRow | null): boolean {
  if (current === null) return true; // gone since: nothing of anyone else's is at the id
  if (after === null) return false; // the turn deleted it, and something new took the id
  const value = (v: unknown) => JSON.stringify(bindable(v) ?? null);
  return ["user_id", "created_at"].every((k) => !(k in after) || !(k in current) || value(current[k]) === value(after[k]));
}

/**
 * Reverse a turn's changes, newest first. Returns how many there were.
 *
 * If a row the turn touched was deleted since and its id reused by another row (someone else's,
 * say), undo would overwrite or delete that row, so it refuses and changes nothing (the caller's
 * transaction rolls back).
 */
export function undoChanges(db: Db, turnId: number): number {
  const rows = db.select().from(changes).where(eq(changes.turnId, turnId)).orderBy(desc(changes.id)).all();
  for (const ch of rows) {
    if (!sameRow(rawRow(db, ch.table, ch.rowId), ch.after)) {
      throw new DomainError("Something this turn changed has been replaced since, so the turn can't be undone.");
    }
    if (ch.action === "create") {
      db.run(sql`delete from ${sql.identifier(ch.table)} where id = ${ch.rowId}`);
    } else if (ch.before) {
      restore(db, ch.table, ch.rowId, ch.before);
    }
  }
  return rows.length;
}
