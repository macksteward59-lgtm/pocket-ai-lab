/**
 * Supabase authentication adapter — the shared login backbone for all three
 * Pocket AI Lab surfaces (website, iOS, desktop).
 *
 * It talks to Supabase's GoTrue auth REST API with the platform `fetch` and adds
 * no dependency. One Supabase project issues the identity, so a user who signs in
 * on any surface is the same account everywhere. The returned user id is what the
 * rest of the product keys per-user data on (e.g. the `owner` of
 * SupabaseMemoryStore), giving one login across web, phone, and desktop.
 *
 * Scope boundary: this establishes *product identity* ("who is the user"). It is
 * NOT APEX authorization ("may this consequential action run") and NOT the
 * human-approval gate. A valid session never implies a tool-use voucher, an
 * APEX receipt, or `authorized: true`. Offline surfaces (desktop/iOS) fall back
 * to local operation when Supabase is unreachable; this adapter is only used when
 * a surface is online and configured.
 */
export class SupabaseAuthError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) {
    super(message);
    this.name = "SupabaseAuthError";
  }
}

export interface SupabaseAuthOptions {
  /** Project URL, e.g. https://abcd.supabase.co */
  url: string;
  /** Supabase anon (public) API key. Safe to ship to clients; it is not a secret grant. */
  anonKey: string;
  /** Injectable fetch for tests / non-global environments. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

export interface SupabaseUser {
  id: string;
  email?: string;
}

export interface SupabaseSession {
  accessToken: string;
  refreshToken: string;
  tokenType: string;
  /** Epoch seconds when the access token expires. */
  expiresAt: number;
  user: SupabaseUser;
}

/** signUp may return no session when the project requires email confirmation first. */
export interface SignUpResult {
  user: SupabaseUser | null;
  session: SupabaseSession | null;
}

export class SupabaseAuth {
  private readonly base: string;
  private readonly anonKey: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: SupabaseAuthOptions) {
    if (!options?.url?.trim()) throw new SupabaseAuthError("Supabase url is required");
    if (!options.anonKey?.trim()) throw new SupabaseAuthError("Supabase anonKey is required");
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") throw new SupabaseAuthError("No fetch implementation available");
    this.base = options.url.replace(/\/+$/, "") + "/auth/v1";
    this.anonKey = options.anonKey;
    this.fetchImpl = fetchImpl;
  }

  /** Create an account. Returns a session immediately only if the project auto-confirms. */
  async signUp(email: string, password: string): Promise<SignUpResult> {
    requireCredentials(email, password);
    const body = await this.post("/signup", { email, password });
    const session = parseSession(body);
    const user = session?.user ?? parseUser((body as any)?.user ?? body);
    return { user: user ?? null, session };
  }

  /** Sign in with email + password. Always returns a session on success. */
  async signInWithPassword(email: string, password: string): Promise<SupabaseSession> {
    requireCredentials(email, password);
    const body = await this.post("/token?grant_type=password", { email, password });
    const session = parseSession(body);
    if (!session) throw new SupabaseAuthError("Sign-in did not return a session");
    return session;
  }

  /** Exchange a refresh token for a fresh session. */
  async refreshSession(refreshToken: string): Promise<SupabaseSession> {
    if (!refreshToken?.trim()) throw new SupabaseAuthError("A refresh token is required");
    const body = await this.post("/token?grant_type=refresh_token", { refresh_token: refreshToken });
    const session = parseSession(body);
    if (!session) throw new SupabaseAuthError("Refresh did not return a session");
    return session;
  }

  /** Resolve the user for an access token (validates the token server-side). */
  async getUser(accessToken: string): Promise<SupabaseUser> {
    if (!accessToken?.trim()) throw new SupabaseAuthError("An access token is required");
    const res = await this.fetchImpl(`${this.base}/user`, {
      method: "GET",
      headers: { apikey: this.anonKey, Authorization: `Bearer ${accessToken}` }
    });
    const user = parseUser(await this.parse(res, "getUser"));
    if (!user) throw new SupabaseAuthError("User response was malformed");
    return user;
  }

  /** Revoke the current session. Idempotent from the caller's view. */
  async signOut(accessToken: string): Promise<void> {
    if (!accessToken?.trim()) throw new SupabaseAuthError("An access token is required");
    const res = await this.fetchImpl(`${this.base}/logout`, {
      method: "POST",
      headers: { apikey: this.anonKey, Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" }
    });
    await this.parse(res, "signOut");
  }

  private async post(path: string, payload: unknown): Promise<unknown> {
    const res = await this.fetchImpl(`${this.base}${path}`, {
      method: "POST",
      headers: { apikey: this.anonKey, "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    return this.parse(res, "POST " + path);
  }

  private async parse(res: Response, op: string): Promise<unknown> {
    const text = await res.text().catch(() => "");
    if (!res.ok) {
      let code: string | undefined;
      let message = text.slice(0, 300);
      try {
        const parsed = JSON.parse(text);
        code = parsed?.error_code ?? parsed?.error ?? parsed?.code;
        message = parsed?.msg ?? parsed?.error_description ?? parsed?.message ?? message;
      } catch { /* non-JSON error body */ }
      throw new SupabaseAuthError(`Supabase ${op} failed: ${res.status} ${message}`, res.status, code);
    }
    if (!text) return {};
    try { return JSON.parse(text); } catch { throw new SupabaseAuthError(`Supabase ${op} returned non-JSON`, res.status); }
  }
}

function requireCredentials(email: string, password: string): void {
  if (!email?.trim()) throw new SupabaseAuthError("An email is required");
  if (!password?.trim()) throw new SupabaseAuthError("A password is required");
}

function parseUser(raw: unknown): SupabaseUser | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !r.id) return null;
  return { id: r.id, email: typeof r.email === "string" ? r.email : undefined };
}

/** Parses a GoTrue token response into a session, or null if no access token is present. */
function parseSession(raw: unknown): SupabaseSession | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.access_token !== "string" || !r.access_token) return null;
  const user = parseUser(r.user);
  if (!user) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  const expiresAt = typeof r.expires_at === "number"
    ? r.expires_at
    : nowSec + (typeof r.expires_in === "number" ? r.expires_in : 3600);
  return {
    accessToken: r.access_token,
    refreshToken: typeof r.refresh_token === "string" ? r.refresh_token : "",
    tokenType: typeof r.token_type === "string" ? r.token_type : "bearer",
    expiresAt,
    user
  };
}

/**
 * Builds an auth client from host/client environment variables, or returns
 * `undefined` when Supabase is not configured — so a surface stays offline-first
 * by default. Reuses the shared Supabase project vars; the auth client uses the
 * anon (public) key.
 *   POCKET_SUPABASE_URL, POCKET_SUPABASE_KEY (anon key for client auth)
 */
export function createSupabaseAuthFromEnv(
  env: Record<string, string | undefined> = process.env
): SupabaseAuth | undefined {
  const url = env.POCKET_SUPABASE_URL?.trim();
  const anonKey = (env.POCKET_SUPABASE_ANON_KEY ?? env.POCKET_SUPABASE_KEY)?.trim();
  if (!url || !anonKey) return undefined;
  return new SupabaseAuth({ url, anonKey });
}
