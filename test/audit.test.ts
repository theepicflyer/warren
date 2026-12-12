import path from "node:path";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import {
  auditLog,
  createApp,
  DB_FILE,
  devUser,
  openDatabase,
  runJobs,
  runMigrations,
  schema,
  withActor,
} from "../src/server/index.js";
import { call, FakeClaude, message, NOTES_SQL, notes, say, testApp, testConfig } from "./helpers.js";

const json = { "content-type": "application/json", "x-warren": "1" };

/** The notes app with its table made before start, so its writes can be audited. */
function auditedApp(options: Parameters<typeof testApp>[0] = {}, config = testConfig()) {
  const pre = openDatabase(path.join(config.dataDir, DB_FILE));
  pre.sqlite.exec(NOTES_SQL);
  pre.sqlite.close();
  return testApp({
    config,
    audit: ["notes"],
    routes(api, { db }) {
      api.post("/notes", async (c) => {
        const { body } = await c.req.json();
        const row = db.insert(notes).values({ userId: c.var.user.id, day: "2026-03-03", body }).returning().get();
        return c.json(row);
      });
    },
    ...options,
  });
}

async function signedIn(app: ReturnType<typeof testApp>, name = "Alice") {
  const res = await app.http.request("/api/auth/dev-login", { method: "POST", headers: json, body: JSON.stringify({ name }) });
  const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  return (url: string, init: RequestInit = {}) => app.http.request(url, { ...init, headers: { ...json, cookie } });
}

const brief = (rows: ReturnType<typeof auditLog>) =>
  rows.map((r) => ({ via: r.via, detail: r.detail, action: r.action, before: r.before?.body ?? null, after: r.after?.body ?? null }));

test("every write to an audited table is logged with who made it and how", async () => {
  const claude = new FakeClaude([
    message([call("tu_1", "add_note", { body: "milk" })], "tool_use"),
    message([say("Added milk.")], "end_turn"),
  ]);
  const app = auditedApp({ anthropic: claude });
  const req = await signedIn(app);
  const alice = app.db.select().from(schema.users).where(eq(schema.users.name, "Alice")).get()!;

  // from the web app's API
  const made = await (await req("/api/notes", { method: "POST", body: JSON.stringify({ body: "eggs" }) })).json();

  // by the agent, then undone from the web app
  const res = await req("/api/agent/turns", { method: "POST", body: JSON.stringify({ scope: "2026-03-03", text: "add milk" }) });
  const turn = JSON.parse((await res.text()).split("\n").filter((l) => l.startsWith("data: ")).at(-1)!.slice(6)).turn;
  await req(`/api/agent/turns/${turn.id}/undo`, { method: "POST" });

  // by a job, and with no actor at all
  await runJobs([{ name: "tidy", run: () => void app.db.update(notes).set({ body: "EGGS" }).where(eq(notes.id, made.id)).run() }]);
  app.db.update(notes).set({ body: "EGGS" }).where(eq(notes.id, made.id)).run(); // no change: not logged
  app.db.delete(notes).where(eq(notes.id, made.id)).run();

  const rows = auditLog(app.db, { table: "notes" }).reverse();
  expect(brief(rows)).toEqual([
    { via: "web", detail: "POST /api/notes", action: "insert", before: null, after: "eggs" },
    { via: "agent", detail: `add_note (turn ${turn.id})`, action: "insert", before: null, after: "milk" },
    { via: "web", detail: `POST /api/agent/turns/${turn.id}/undo`, action: "delete", before: "milk", after: null },
    { via: "job", detail: "tidy", action: "update", before: "eggs", after: "EGGS" },
    { via: "system", detail: null, action: "delete", before: "EGGS", after: null },
  ]);
  expect(rows.slice(0, 3).map((r) => r.userId)).toEqual([alice.id, alice.id, alice.id]);
  expect(rows.slice(3).map((r) => r.userId)).toEqual([null, null]);
  expect(rows[0]).toMatchObject({ rowId: made.id, after: { id: made.id, user_id: alice.id, day: "2026-03-03", body: "eggs" } });
  expect(rows[0]!.at).toBeInstanceOf(Date);
  expect(auditLog(app.db, { userId: alice.id, limit: 1 })[0]!.detail).toContain("undo");
});

test("concurrent actors don't mix, and a condition keeps rows out", () => {
  const app = auditedApp({ audit: [{ table: "notes", when: (row) => `${row}.day <> 'reference'` }] });
  const user = devUser(app.db, "A");
  const add = (day: string) => app.db.insert(notes).values({ userId: user.id, day, body: day }).run();
  withActor({ userId: user.id, via: "mcp", detail: "add" }, () => {
    add("2026-01-01");
    withActor({ userId: null, via: "job", detail: "inner" }, () => add("2026-01-02"));
    add("reference");
  });
  expect(auditLog(app.db).reverse().map((r) => [r.via, r.detail, r.after?.day])).toEqual([
    ["mcp", "add", "2026-01-01"],
    ["job", "inner", "2026-01-02"],
  ]);
});

test("the triggers follow the schema: dropped for migrations, rebuilt with new columns on start", () => {
  const config = testConfig();
  const first = auditedApp({}, config);
  first.database.sqlite.exec("alter table notes add column tag text");
  first.database.sqlite.close();

  const second = createApp({ name: "notes", config, audit: ["notes"] });
  const user = devUser(second.db, "A");
  second.database.sqlite.exec(`insert into notes (user_id, day, body, tag) values (${user.id}, '2026-01-01', 'x', 'red')`);
  expect(auditLog(second.db)[0]!.after).toMatchObject({ body: "x", tag: "red" });

  // With the triggers naming it, the column couldn't be dropped; migrations take them off first.
  expect(() => second.database.sqlite.exec("alter table notes drop column tag")).toThrow();
  runMigrations(second.database);
  second.database.sqlite.exec("alter table notes drop column tag");
  second.database.sqlite.close();
});
