import { and, eq, ne } from "drizzle-orm";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import { type User, users } from "./schema.js";

export function upsertUser(
  db: Db,
  input: { sub: string; email?: string | null; name?: string | null },
): User {
  const existing = db.select().from(users).where(eq(users.oidcSub, input.sub)).get();
  if (!existing) {
    const name = input.name || (input.email || "user").split("@")[0]!;
    return db
      .insert(users)
      .values({ oidcSub: input.sub, email: input.email ?? null, name })
      .returning()
      .get();
  }
  return db
    .update(users)
    .set({ email: input.email || existing.email, name: input.name || existing.name })
    .where(eq(users.id, existing.id))
    .returning()
    .get();
}

export function devUser(db: Db, name: string): User {
  const slug = name.trim().toLowerCase();
  return upsertUser(db, { sub: `dev:${slug}`, email: `${slug}@dev.local`, name: name.trim() });
}

export function userBySub(db: Db, sub: string): User | undefined {
  return db.select().from(users).where(eq(users.oidcSub, sub)).get();
}

export function userById(db: Db, id: number): User | undefined {
  return db.select().from(users).where(eq(users.id, id)).get();
}

/**
 * Whether this person may still use the app. ALLOWED_EMAILS is checked on every request and MCP
 * call, not only at sign-in, so taking someone off it ends their access at once.
 */
export function isAllowed(config: Pick<Config, "allowedEmails" | "devLogin">, user: User): boolean {
  if (user.oidcSub.startsWith("dev:")) return config.devLogin;
  if (!config.allowedEmails.size) return true;
  return user.email !== null && config.allowedEmails.has(user.email.toLowerCase());
}

/**
 * Whether another login already holds this email. The provider's `email` claim is whatever the
 * account's profile says, so an allowed address belongs to the first login that signed in with it.
 */
export function emailTakenByOther(db: Db, email: string, sub: string): boolean {
  return !!db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.email, email), ne(users.oidcSub, sub)))
    .get();
}
