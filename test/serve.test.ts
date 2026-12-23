import http from "node:http";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { devUser, schema } from "../src/server/index.js";
import { call, FakeClaude, freePort, message, notes, say, testApp } from "./helpers.js";

let app: ReturnType<typeof testApp>;
let base: string;
let interrupted: number;
/** Holds Claude's first answer back until the test lets it go. */
let letGo: () => void;
const held = new Promise<void>((resolve) => (letGo = resolve));

beforeAll(async () => {
  const port = await freePort();
  const claude = new FakeClaude([
    message([call("tu_1", "add_note", { body: "tea" })], "tool_use"),
    message([say("Added tea.")], "end_turn"),
  ]);
  const { stream } = claude.beta.messages;
  claude.beta.messages.stream = (params) => {
    const answer = stream(params);
    return { ...answer, finalMessage: () => held.then(answer.finalMessage) };
  };
  app = testApp({ anthropic: claude }, { PORT: String(port), HOST: "127.0.0.1", MCP_DEV_USER: "Alice" });
  base = `http://127.0.0.1:${port}`;
  const thread = app.db.insert(schema.threads).values({ userId: devUser(app.db, "Alice").id, scope: "x", model: "m" }).returning().get();
  interrupted = app.db.insert(schema.turns).values({ threadId: thread.id, status: "running" }).returning().get().id;
  await app.start();
});
afterAll(() => app.stop());

async function mcp(method: string, params: unknown) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  const data = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("") || text;
  return { status: res.status, body: JSON.parse(data) };
}

test("the API and MCP are served from one port", async () => {
  expect((await (await fetch(`${base}/api/health`)).json()).ok).toBe(true);
  const listed = await mcp("tools/list", {});
  expect(listed.status).toBe(200);
  // only the tools exposed to MCP, with read-only ones marked
  expect(listed.body.result.tools.map((t: { name: string }) => t.name)).toEqual(["list_notes"]);
  expect(listed.body.result.tools[0].annotations.readOnlyHint).toBe(true);
});

test("an MCP tool call runs the same tool as the agent, as the signed-in person", async () => {
  const alice = devUser(app.db, "Alice");
  app.db.insert(notes).values({ userId: alice.id, day: "2026-03-03", body: "milk" }).run();
  app.db.insert(notes).values({ userId: devUser(app.db, "Bob").id, day: "2026-03-03", body: "secret" }).run();
  const out = await mcp("tools/call", { name: "list_notes", arguments: { day: "2026-03-03" } });
  expect(out.body.result.content).toEqual([{ type: "text", text: "#1 milk" }]);

  const bad = await mcp("tools/call", { name: "list_notes", arguments: { day: 5 } });
  expect(JSON.stringify(bad.body)).toContain("day");
  expect(bad.body.result?.isError ?? !!bad.body.error).toBe(true);
});

test("a turn cut off when the server stopped is an error once it starts again", () => {
  expect(app.db.select().from(schema.turns).where(eq(schema.turns.id, interrupted)).get()!.status).toBe("error");
});

test("a turn runs to the end when the browser leaves as soon as the message is sent", async () => {
  const json = { "content-type": "application/json", "x-warren": "1" };
  const login = await fetch(`${base}/api/auth/dev-login`, { method: "POST", headers: json, body: JSON.stringify({ name: "Alice" }) });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const body = JSON.stringify({ scope: "2026-04-04", text: "add tea", client_id: "a-client-made-id-1" });
  // The connection is cut the moment the last byte has gone out, before any answer.
  await new Promise<void>((resolve) => {
    const req = http.request(`${base}/api/agent/turns`, { method: "POST", headers: { ...json, cookie, "content-length": String(body.length) } });
    req.on("error", () => {});
    req.on("close", () => resolve());
    req.end(body, () => setTimeout(() => req.destroy(), 20));
  });
  letGo();
  const turns = async () =>
    (await (await fetch(`${base}/api/agent/turns?scope=2026-04-04`, { headers: { cookie } })).json()).turns as Record<string, unknown>[];
  await vi.waitFor(async () => expect((await turns())[0]?.status).toBe("ok"));
  expect(await turns()).toMatchObject([{ client_id: "a-client-made-id-1", reply_text: "Added tea." }]);
});
