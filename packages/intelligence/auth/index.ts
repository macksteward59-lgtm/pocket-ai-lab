/**
 * Shared product authentication (Supabase) for the website, iOS, and desktop
 * surfaces. One project issues identity so a user is the same account on every
 * surface. Identity is not APEX authorization: a session never implies a tool
 * voucher, a receipt, or `authorized: true`.
 */
export {
  SupabaseAuth, SupabaseAuthError, createSupabaseAuthFromEnv,
  type SupabaseAuthOptions, type SupabaseUser, type SupabaseSession, type SignUpResult
} from "./SupabaseAuth";
