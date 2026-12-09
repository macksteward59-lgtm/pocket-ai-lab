import { describe, expect, it } from "vitest";
import { SupabaseAuth, SupabaseAuthError, createSupabaseAuthFromEnv } from "../auth/SupabaseAuth";

/** A minimal fake of the GoTrue endpoints the adapter uses. */
function fakeGoTrue() {
  const users = new Map<string, { id: string; password: string }>();
  const sessions = new Map<string, string>(); // accessToken -> email
  let seq = 0;

  const session = (email: string) => {
    const id = users.get(email)!.id;
    const access = `access-${++seq}`;
    sessions.set(access, email);
    return { access_token: access, refresh_token: `refresh-${seq}`, token_type: "bearer", expires_in: 3600, user: { id, email } };
  };

  const fetchImpl = (async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const p = url.pathname;
    const grant = url.searchParams.get("grant_type");
    const body = init.body ? JSON.parse(init.body) : {};
    const auth = (init.headers?.Authorization as string | undefined)?.replace("Bearer ", "");
    const json = (status: number, obj: unknown) => new Response(JSON.stringify(obj), { status });

    if (p.endsWith("/signup")) {
      if (users.has(body.email)) return json(400, { msg: "already registered" });
      users.set(body.email, { id: `uid-${++seq}`, password: body.password });
      return json(200, session(body.email)); // auto-confirm project
    }
    if (p.endsWith("/token") && grant === "password") {
      const u = users.get(body.email);
      if (!u || u.password !== body.password) return json(400, { error: "invalid_grant", error_description: "Invalid login credentials" });
      return json(200, session(body.email));
    }
    if (p.endsWith("/token") && grant === "refresh_token") {
      const email = [...sessions.values()][0];
      if (!email) return json(400, { error: "invalid_grant" });
      return json(200, session(email));
    }
    if (p.endsWith("/user")) {
      const email = auth ? sessions.get(auth) : undefined;
      if (!email) return json(401, { msg: "invalid token" });
      return json(200, { id: users.get(email)!.id, email });
    }
    if (p.endsWith("/logout")) {
      if (auth) sessions.delete(auth);
      return new Response(null, { status: 204 });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  return { fetchImpl, users, sessions };
}

const make = (fetchImpl: typeof fetch) => new SupabaseAuth({ url: "https://proj.supabase.co", anonKey: "anon-key", fetchImpl });

describe("SupabaseAuth", () => {
  it("requires url and anonKey", () => {
    expect(() => new SupabaseAuth({ url: "", anonKey: "k" } as any)).toThrow(/url is required/);
    expect(() => new SupabaseAuth({ url: "https://x", anonKey: "" } as any)).toThrow(/anonKey is required/);
  });

  it("signs up, signs in, resolves the same user id, and signs out", async () => {
    const { fetchImpl, sessions } = fakeGoTrue();
    const auth = make(fetchImpl);

    const signup = await auth.signUp("a@b.co", "pw12345");
    expect(signup.user?.id).toMatch(/^uid-/);
    expect(signup.session?.accessToken).toBeTruthy();

    const session = await auth.signInWithPassword("a@b.co", "pw12345");
    expect(session.user.email).toBe("a@b.co");
    expect(session.user.id).toBe(signup.user!.id); // same account across calls/surfaces

    const user = await auth.getUser(session.accessToken);
    expect(user.id).toBe(session.user.id);

    await auth.signOut(session.accessToken);
    expect(sessions.has(session.accessToken)).toBe(false);
    await expect(auth.getUser(session.accessToken)).rejects.toMatchObject({ name: "SupabaseAuthError", status: 401 });
  });

  it("rejects bad credentials with a typed error", async () => {
    const { fetchImpl } = fakeGoTrue();
    const auth = make(fetchImpl);
    await auth.signUp("a@b.co", "right-pw");
    await expect(auth.signInWithPassword("a@b.co", "wrong-pw"))
      .rejects.toMatchObject({ name: "SupabaseAuthError", status: 400, code: "invalid_grant" });
  });

  it("refreshes a session", async () => {
    const { fetchImpl } = fakeGoTrue();
    const auth = make(fetchImpl);
    await auth.signUp("a@b.co", "pw12345");
    const s1 = await auth.signInWithPassword("a@b.co", "pw12345");
    const s2 = await auth.refreshSession(s1.refreshToken);
    expect(s2.accessToken).toBeTruthy();
    expect(s2.accessToken).not.toBe(s1.accessToken);
  });

  it("validates inputs before any network call", async () => {
    const auth = make((() => { throw new Error("should not be called"); }) as unknown as typeof fetch);
    await expect(auth.signInWithPassword("", "pw")).rejects.toThrow(/email is required/);
    await expect(auth.signInWithPassword("a@b.co", "")).rejects.toThrow(/password is required/);
    await expect(auth.getUser("")).rejects.toThrow(/access token is required/);
    await expect(auth.refreshSession("")).rejects.toThrow(/refresh token is required/);
  });

  it("stays offline-first: the env factory returns undefined unless configured", () => {
    expect(createSupabaseAuthFromEnv({})).toBeUndefined();
    expect(createSupabaseAuthFromEnv({ POCKET_SUPABASE_URL: "https://x.supabase.co" })).toBeUndefined();
    expect(createSupabaseAuthFromEnv({ POCKET_SUPABASE_URL: "https://x.supabase.co", POCKET_SUPABASE_KEY: "k" }))
      .toBeInstanceOf(SupabaseAuth);
  });
});
