/**
 * The audit log: every insert, update and delete of the app's tables, with the row before and
 * after, who made it and how. SQLite triggers write it, so no code path can skip it: the API, the
 * agent, MCP, jobs, undo and anything run at start all land here.
 *
 * Who and how come from the actor in effect when the write runs (`withActor`, kept in
 * AsyncLocalStorage so concurrent requests don't mix), which the triggers read through SQL
 * functions registered on the connection. Writes made with no actor (start-up, imports) are
 * recorded as "system".
 *
 * The triggers are dropped before migrations (a trigger naming a column stops it being dropped)
 * and created again from the tables' current columns after them, so they always match the schema.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type Database from "better-sqlite3";
import { desc, eq, and, type SQL } from "drizzle-orm";
import type { Db } from "./db.js";
import { audit } from "./schema.js";

export type Via = "web" | "agent" | "mcp" | "job" | "system";

export interface Actor {
  /** The person, or null for the system. */
  userId: number | null;
  via: Via;
  /** What it was: "POST /api/entries", a tool's name, a job's name. */
  detail?: string;
}

const current = new AsyncLocalStorage<Actor>();

/** Run `fn` with writes attributed to `actor`. Works across awaits inside `fn`. */
export function withActor<T>(actor: Actor, fn: () => T): T {
  return current.run(actor, fn);
}

export function currentActor(): Actor | undefined {
  return current.getStore();
}

/** The SQL functions the triggers call. Registered on every connection, so any write can run. */
export function registerAuditFunctions(sqlite: Database.Database): void {
  const opts = { deterministic: false, varargs: false } as const;
  sqlite.function(
    "warren_audit_user",
    opts,
    () => current.getStore()?.userId ?? null,
  );
  sqlite.function(
    "warren_audit_via",
    opts,
    () => current.getStore()?.via ?? "system",
  );
  sqlite.function(
    "warren_audit_detail",
    opts,
    () => current.getStore()?.detail ?? null,
  );
  sqlite.function("warren_audit_now", opts, () => Date.now());
}

/**
 * A table to audit: its name, or its name and a condition on the row (`row` is `NEW` or `OLD`) for
 * tables that also hold data nobody edits, such as reference foods.
 */
export type AuditTable =
  | string
  | { table: string; when: (row: "NEW" | "OLD") => string };

const PREFIX = "warren_audit_trg_";
const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

export function dropAuditTriggers(sqlite: Database.Database): void {
  const names = sqlite
    .prepare(
      "select name from sqlite_master where type = 'trigger' and name like ?",
    )
    .pluck()
    .all(`${PREFIX}%`) as string[];
  for (const name of names)
    sqlite.exec(`drop trigger if exists ${ident(name)}`);
}

/** Create the audit triggers for `tables`, replacing any from before. */
export function installAuditTriggers(
  sqlite: Database.Database,
  tables: readonly AuditTable[],
): void {
  dropAuditTriggers(sqlite);
  for (const spec of tables) {
    const table = typeof spec === "string" ? spec : spec.table;
    const when = typeof spec === "string" ? null : spec.when;
    const columns = (
      sqlite.prepare(`pragma table_info(${ident(table)})`).all() as {
        name: string;
      }[]
    ).map((c) => c.name);
    if (!columns.length) throw new Error(`audit: no table ${table}`);
    const json = (row: "NEW" | "OLD") =>
      `json_object(${columns.map((c) => `${literal(c)}, ${row}.${ident(c)}`).join(", ")})`;
    const insert = (
      action: string,
      rowId: string,
      before: string,
      after: string,
    ) =>
      `insert into warren_audit (at, user_id, via, detail, table_name, row_id, action, before, after) values ` +
      `(warren_audit_now(), warren_audit_user(), warren_audit_via(), warren_audit_detail(), ${literal(table)}, ${rowId}, '${action}', ${before}, ${after});`;
    const name = (action: string) => ident(`${PREFIX}${table}_${action}`);
    const on = ident(table);
    const changed = `${json("OLD")} is not ${json("NEW")}`;
    const updateWhen = when
      ? `(${when("OLD")} or ${when("NEW")}) and ${changed}`
      : changed;
    sqlite.exec(
      `create trigger ${name("insert")} after insert on ${on}${when ? ` when ${when("NEW")}` : ""} begin ` +
        `${insert("insert", "NEW.rowid", "null", json("NEW"))} end;` +
        `create trigger ${name("update")} after update on ${on} when ${updateWhen} begin ` +
        `${insert("update", "NEW.rowid", json("OLD"), json("NEW"))} end;` +
        `create trigger ${name("delete")} after delete on ${on}${when ? ` when ${when("OLD")}` : ""} begin ` +
        `${insert("delete", "OLD.rowid", json("OLD"), "null")} end;`,
    );
  }
}

/** Audit rows, newest first. */
export function auditLog(
  db: Db,
  filter: {
    table?: string;
    rowId?: number;
    userId?: number;
    limit?: number;
  } = {},
) {
  const where: SQL[] = [];
  if (filter.table !== undefined) where.push(eq(audit.table, filter.table));
  if (filter.rowId !== undefined) where.push(eq(audit.rowId, filter.rowId));
  if (filter.userId !== undefined) where.push(eq(audit.userId, filter.userId));
  return db
    .select()
    .from(audit)
    .where(and(...where))
    .orderBy(desc(audit.id))
    .limit(filter.limit ?? 100)
    .all();
}
