/** Browser sign-in: OIDC against Pocket ID, with a user picker for local development. */
import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { withActor } from "./audit.js";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import * as oidc from "openid-client";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import { type User, sessions } from "./schema.js";
import { devUser, emailTakenByOther, isAllowed, upsertUser, userById } from "./users.js";

export type AppEnv = { Variables: { user: User } };

/** A session ends after this many days without use. */
export const SESSION_DAYS = 180;
const SESSION_MS = SESSION_DAYS * 24 * 3600 * 1000;
/** How stale `last_seen_at` may get before a request renews it, to keep writes rare. */
const RENEW_MS = 3600 * 1000;

const hashToken = (token: string) => crypto.createHash("sha256").update(token).digest("hex");
/** Cross-site forms can't set custom headers, so requiring one blocks CSRF on state-changing calls. */
export const CSRF_HEADER = "x-warren";

export interface AuthDeps {
  db: Db;
  config: Config;
  /** Names the cookies, so two apps on one parent domain don't collide. */
  appName: string;
  /** Key for signing cookies, derived from the deployment's secret. */
  cookieKey: string;
  /** Extra fields for GET /api/me. */
  me?(user: User): Record<string, unknown>;
}

export function requireCsrfHeader(): MiddlewareHandler {
  return async (c, next) => {
    const safe = ["GET", "HEAD", "OPTIONS"].includes(c.req.method);
    if (!safe && c.req.path.startsWith("/api/") && c.req.header(CSRF_HEADER) !== "1") {
      return c.json({ detail: `missing ${CSRF_HEADER} header` }, 403);
    }
    await next();
  };
}

export function createAuth(deps: AuthDeps) {
  const { db, config, appName, cookieKey } = deps;
  const sessionCookie = `${appName}_session`;
  const loginCookie = `${appName}_login`;
  const cookieOptions = { path: "/", httpOnly: true, sameSite: "Lax", secure: config.https } as const;
  const redirectUri = `${config.publicUrl}/auth/web/callback`;

  let discovered: Promise<oidc.Configuration> | null = null;
  const provider = (): Promise<oidc.Configuration> => {
    if (!config.oidc) throw new Error("OIDC is not configured");
    const { issuer, clientId, clientSecret } = config.oidc;
    discovered ??= oidc
      .discovery(new URL(issuer), clientId, clientSecret, undefined, {
        // http issuers are for local development and tests only
        execute: issuer.startsWith("http://") ? [oidc.allowInsecureRequests] : [],
      })
      .catch((err) => {
        discovered = null;
        throw err;
      });
    return discovered;
  };

  async function signIn(c: Context, user: User): Promise<void> {
    const token = crypto.randomBytes(32).toString("base64url");
    db.insert(sessions).values({ tokenHash: hashToken(token), userId: user.id, lastSeenAt: new Date() }).run();
    await setSignedCookie(c, sessionCookie, token, cookieKey, {
      ...cookieOptions,
      maxAge: SESSION_DAYS * 24 * 3600,
    });
  }

  async function currentUser(c: Context): Promise<User | undefined> {
    const token = await getSignedCookie(c, cookieKey, sessionCookie);
    if (!token) return undefined;
    const tokenHash = hashToken(token);
    const session = db.select().from(sessions).where(eq(sessions.tokenHash, tokenHash)).get();
    if (!session) return undefined;
    const now = Date.now();
    const user = userById(db, session.userId);
    if (!user || now - session.lastSeenAt.getTime() > SESSION_MS || !isAllowed(config, user)) {
      db.delete(sessions).where(eq(sessions.tokenHash, tokenHash)).run();
      return undefined;
    }
    if (now - session.lastSeenAt.getTime() > RENEW_MS) {
      db.update(sessions).set({ lastSeenAt: new Date(now) }).where(eq(sessions.tokenHash, tokenHash)).run();
    }
    return user;
  }

  /** Middleware: 401 unless signed in; sets `c.var.user`. */
  const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
    const user = await currentUser(c);
    if (!user) return c.json({ detail: "Not signed in" }, 401);
    c.set("user", user);
    // Whatever this request writes is the person's, from the web app.
    await withActor({ userId: user.id, via: "web", detail: `${c.req.method} ${c.req.path}` }, next);
  };

  const routes = new Hono();

  routes.get("/api/auth/config", (c) => c.json({ oidc: config.oidc !== null, dev: config.devLogin }));

  routes.get("/api/me", async (c) => {
    const user = await currentUser(c);
    if (!user) return c.json({ detail: "Not signed in" }, 401);
    return c.json({ id: user.id, name: user.name, email: user.email, ...deps.me?.(user) });
  });

  routes.get("/auth/login", async (c) => {
    if (!config.oidc) return c.redirect("/login");
    const verifier = oidc.randomPKCECodeVerifier();
    const state = oidc.randomState();
    const url = oidc.buildAuthorizationUrl(await provider(), {
      redirect_uri: redirectUri,
      scope: "openid profile email",
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: "S256",
      state,
    });
    await setSignedCookie(c, loginCookie, JSON.stringify({ verifier, state }), cookieKey, {
      ...cookieOptions,
      maxAge: 600,
    });
    return c.redirect(url.href);
  });

  routes.get("/auth/web/callback", async (c) => {
    if (!config.oidc) return c.notFound();
    const pending = await getSignedCookie(c, cookieKey, loginCookie);
    deleteCookie(c, loginCookie, { path: "/" });
    if (!pending) return c.text("Login expired. Go back and try again.", 400);
    const { verifier, state } = JSON.parse(pending) as { verifier: string; state: string };
    let claims: oidc.IDToken | undefined;
    try {
      // The provider redirected to the public URL; behind a proxy the request's own URL differs.
      const current = new URL(redirectUri + new URL(c.req.url).search);
      const tokens = await oidc.authorizationCodeGrant(await provider(), current, {
        pkceCodeVerifier: verifier,
        expectedState: state,
      });
      claims = tokens.claims();
    } catch (err) {
      console.warn("warren: login failed", err);
      return c.text("Login failed. Go back and try again.", 400);
    }
    if (!claims?.sub) return c.text("Login failed: no identity returned.", 400);
    const email = typeof claims.email === "string" ? claims.email.toLowerCase() : null;
    if (config.allowedEmails.size && (!email || !config.allowedEmails.has(email))) {
      return c.text("This account isn't allowed to use this app.", 403);
    }
    if (email && emailTakenByOther(db, email, claims.sub)) {
      console.warn("warren: login refused: its email belongs to another account");
      return c.text("This email belongs to another account in this app.", 403);
    }
    const name = [claims.name, claims.preferred_username].find((v) => typeof v === "string") as
      | string
      | undefined;
    await signIn(c, upsertUser(db, { sub: claims.sub, email, name }));
    return c.redirect("/");
  });

  routes.post("/api/auth/dev-login", async (c) => {
    if (!config.devLogin) return c.notFound();
    const body = (await c.req.json().catch(() => ({}))) as { name?: unknown };
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) return c.json({ detail: "name required" }, 400);
    await signIn(c, devUser(db, name));
    return c.json({ ok: true });
  });

  routes.post("/api/auth/logout", async (c) => {
    const token = await getSignedCookie(c, cookieKey, sessionCookie);
    if (token) db.delete(sessions).where(eq(sessions.tokenHash, hashToken(token))).run();
    deleteCookie(c, sessionCookie, { path: "/" });
    return c.json({ ok: true });
  });

  return { routes, requireUser, currentUser };
}
