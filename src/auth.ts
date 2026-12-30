import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { AppConfig } from "./config";
import type { Db } from "./db";
import { nowIso, tx } from "./db";
import type { Metrics } from "./metrics";
import {
  HttpError,
  getCookie,
  isValidEmail,
  randomToken,
  safeEqual,
  serializeCookie,
  sha256Hex,
} from "./util";

export const SESSION_COOKIE = "fmf_session";
export const CHALLENGE_COOKIE = "fmf_wa";
export const PLACEHOLDER_EMAIL_DOMAIN = "@passkey.invalid";

/** Passkey-only accounts store a non-routable placeholder; only Pro alert signup sets a real email. */
export function placeholderEmail(userId: string): string {
  return `${userId}${PLACEHOLDER_EMAIL_DOMAIN}`;
}

export function contactEmail(user: Pick<UserRow, "email">): string | null {
  if (!user.email || user.email.toLowerCase().endsWith(PLACEHOLDER_EMAIL_DOMAIN)) return null;
  return user.email;
}

export type UserRow = {
  id: string;
  email: string;
  name: string;
  role: string;
  pro_until: string | null;
  notification_mode: string;
  advance_hours: number;
  digest_frequency: string;
  digest_limit: number;
  last_digest_at: string | null;
  notifications_enabled: number;
  created_at: string;
  updated_at: string;
};

export type CredentialRow = {
  id: string;
  user_id: string;
  public_key: string;
  counter: number;
  transports: string;
  device_type: string;
  backed_up: number;
  created_at: string;
  last_used_at: string | null;
};

export type PublicUser = {
  id: string;
  email: string | null;
  name: string;
  role: string;
  is_admin: boolean;
  pro: boolean;
  pro_until: string | null;
  created_at: string;
  passkeys: number;
};

type ChallengeRow = {
  id: string;
  kind: string;
  challenge: string;
  user_id: string | null;
  email: string | null;
  name: string | null;
  expires_at: string;
};

type SessionRow = UserRow & { token_hash: string; expires_at: string };

export function isPro(user: Pick<UserRow, "pro_until">): boolean {
  return Boolean(user.pro_until && new Date(user.pro_until).getTime() > Date.now());
}

export class AuthService {
  constructor(
    private db: Db,
    private config: AppConfig,
    private metrics: Metrics,
  ) {}

  getUserById(id: string): UserRow | null {
    return this.db.query<UserRow, [string]>("SELECT * FROM users WHERE id = ?").get(id) ?? null;
  }

  getUserByEmail(email: string): UserRow | null {
    if (!email || email.toLowerCase().endsWith(PLACEHOLDER_EMAIL_DOMAIN)) return null;
    return this.db.query<UserRow, [string]>("SELECT * FROM users WHERE email = ? COLLATE NOCASE").get(email) ?? null;
  }

  adminCount(): number {
    return this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get()?.n ?? 0;
  }

  passkeyCount(userId: string): number {
    return (
      this.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM credentials WHERE user_id = ?").get(userId)?.n ?? 0
    );
  }

  publicUser(user: UserRow): PublicUser {
    return {
      id: user.id,
      email: contactEmail(user),
      name: user.name,
      role: user.role,
      is_admin: user.role === "admin",
      pro: isPro(user),
      pro_until: user.pro_until,
      created_at: user.created_at,
      passkeys: this.passkeyCount(user.id),
    };
  }

  sessionCookie(token: string): string {
    return serializeCookie(SESSION_COOKIE, token, {
      maxAge: this.config.sessionDays * 86400,
      secure: this.config.secureCookies,
      httpOnly: true,
    });
  }

  challengeCookie(id: string): string {
    return serializeCookie(CHALLENGE_COOKIE, id, {
      maxAge: 600,
      secure: this.config.secureCookies,
      httpOnly: true,
    });
  }

  clearCookie(name: string): string {
    return serializeCookie(name, "", { maxAge: 0, secure: this.config.secureCookies, httpOnly: true });
  }

  createSession(userId: string, userAgent: string): string {
    const token = randomToken(32);
    const now = new Date();
    const expires = new Date(now.getTime() + this.config.sessionDays * 86400 * 1000);
    this.db
      .query("INSERT INTO sessions (token_hash, user_id, created_at, expires_at, user_agent) VALUES (?, ?, ?, ?, ?)")
      .run(sha256Hex(token), userId, now.toISOString(), expires.toISOString(), userAgent.slice(0, 250));
    return token;
  }

  getSession(req: Request): { user: UserRow; tokenHash: string } | null {
    const token = getCookie(req, SESSION_COOKIE);
    if (!token) return null;
    const hash = sha256Hex(token);
    const row = this.db
      .query<SessionRow, [string]>(
        `SELECT u.*, s.token_hash, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ?`,
      )
      .get(hash);
    if (!row) return null;
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      this.db.query("DELETE FROM sessions WHERE token_hash = ?").run(hash);
      return null;
    }
    return { user: row, tokenHash: hash };
  }

  destroySessionByRequest(req: Request): void {
    const token = getCookie(req, SESSION_COOKIE);
    if (token) this.db.query("DELETE FROM sessions WHERE token_hash = ?").run(sha256Hex(token));
  }

  cleanup(): void {
    const now = nowIso();
    this.db.query("DELETE FROM sessions WHERE expires_at <= ?").run(now);
    this.db.query("DELETE FROM webauthn_challenges WHERE expires_at <= ?").run(now);
  }

  private storeChallenge(
    kind: string,
    challenge: string,
    fields: { userId?: string | null; email?: string | null; name?: string | null } = {},
  ): string {
    this.cleanup();
    const id = randomToken(24);
    const expires = new Date(Date.now() + 600_000).toISOString();
    this.db
      .query(
        "INSERT INTO webauthn_challenges (id, kind, challenge, user_id, email, name, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(id, kind, challenge, fields.userId ?? null, fields.email ?? null, fields.name ?? null, expires, nowIso());
    return id;
  }

  private takeChallenge(req: Request, kinds: string[]): ChallengeRow {
    const id = getCookie(req, CHALLENGE_COOKIE);
    if (!id) throw new HttpError(400, "challenge_missing", "Start the passkey step again from this browser.");
    const row = this.db.query<ChallengeRow, [string]>("SELECT * FROM webauthn_challenges WHERE id = ?").get(id);
    this.db.query("DELETE FROM webauthn_challenges WHERE id = ?").run(id);
    if (!row || !kinds.includes(row.kind) || new Date(row.expires_at).getTime() <= Date.now()) {
      throw new HttpError(400, "challenge_expired", "Your passkey prompt expired. Please try again.");
    }
    return row;
  }

  /** Normal signup is passkey-only: no email is requested or stored. */
  async beginRegistration(input: { name?: unknown }) {
    const name = String(input.name ?? "").trim().slice(0, 80);
    if (name.length < 1) throw new HttpError(400, "invalid_name", "Tell us what to call you.");
    const userId = crypto.randomUUID();
    const options = await generateRegistrationOptions({
      rpName: this.config.rpName,
      rpID: this.config.rpId,
      userName: name,
      userDisplayName: name,
      userID: new TextEncoder().encode(userId),
      attestationType: "none",
      authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
    });
    const challengeId = this.storeChallenge("registration", options.challenge, { userId, email: null, name });
    return { options, cookie: this.challengeCookie(challengeId) };
  }

  /** First-time operator setup, available only via the private admin route. */
  async beginAdminRegistration(input: { email?: unknown; name?: unknown; code?: unknown }) {
    if (this.adminCount() > 0) {
      throw new HttpError(409, "admin_exists", "An administrator is already configured. Sign in with your admin passkey instead.");
    }
    const email = String(input.email ?? "").trim().toLowerCase();
    const name = String(input.name ?? "").trim().slice(0, 80);
    const code = String(input.code ?? "").trim();
    if (!isValidEmail(email)) throw new HttpError(400, "invalid_email", "Enter a valid admin email address.");
    if (name.length < 1) throw new HttpError(400, "invalid_name", "Tell us what to call you.");
    if (this.config.adminEmails.size > 0 && !this.config.adminEmails.has(email)) {
      throw new HttpError(403, "admin_email_not_allowed", "That email is not listed as an allowed administrator.");
    }
    if (!this.config.adminSignupCode || !safeEqual(code, this.config.adminSignupCode)) {
      throw new HttpError(403, "invalid_admin_code", "That admin setup code is not correct.");
    }
    if (this.getUserByEmail(email)) throw new HttpError(409, "email_in_use", "That email already has an account.");
    const userId = crypto.randomUUID();
    const options = await generateRegistrationOptions({
      rpName: this.config.rpName,
      rpID: this.config.rpId,
      userName: email,
      userDisplayName: name,
      userID: new TextEncoder().encode(userId),
      attestationType: "none",
      authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
    });
    const challengeId = this.storeChallenge("admin_registration", options.challenge, { userId, email, name });
    return { options, cookie: this.challengeCookie(challengeId) };
  }

  private async verifyRegistration(response: RegistrationResponseJSON, challenge: ChallengeRow) {
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response,
        expectedChallenge: challenge.challenge,
        expectedOrigin: this.config.baseUrl,
        expectedRPID: this.config.rpId,
        requireUserVerification: false,
      });
    } catch {
      this.metrics.increment("fleamarketfinder_auth_events_total", "Passkey and session events.", { event: "register_failed" });
      throw new HttpError(400, "passkey_verification_failed", "That passkey could not be verified. Please try again.");
    }
    if (!verification.verified || !verification.registrationInfo) {
      this.metrics.increment("fleamarketfinder_auth_events_total", "Passkey and session events.", { event: "register_failed" });
      throw new HttpError(400, "passkey_verification_failed", "That passkey could not be verified. Please try again.");
    }
    return verification.registrationInfo;
  }

  private insertCredential(userId: string, info: Awaited<ReturnType<AuthService["verifyRegistration"]>>, now: string): void {
    this.db
      .query(
        "INSERT INTO credentials (id, user_id, public_key, counter, transports, device_type, backed_up, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        info.credential.id,
        userId,
        Buffer.from(info.credential.publicKey).toString("base64url"),
        info.credential.counter,
        JSON.stringify(info.credential.transports ?? []),
        info.credentialDeviceType,
        info.credentialBackedUp ? 1 : 0,
        now,
      );
  }

  async finishRegistration(response: RegistrationResponseJSON, req: Request) {
    const challenge = this.takeChallenge(req, ["registration"]);
    if (!challenge.user_id || !challenge.name) {
      throw new HttpError(400, "challenge_invalid", "Passkey setup could not be matched. Please try again.");
    }
    const info = await this.verifyRegistration(response, challenge);
    const now = nowIso();
    tx(this.db, () => {
      this.db
        .query("INSERT INTO users (id, email, name, role, created_at, updated_at) VALUES (?, ?, ?, 'user', ?, ?)")
        .run(challenge.user_id!, placeholderEmail(challenge.user_id!), challenge.name!, now, now);
      this.insertCredential(challenge.user_id!, info, now);
    });
    const user = this.getUserById(challenge.user_id)!;
    const token = this.createSession(user.id, req.headers.get("user-agent") ?? "");
    this.metrics.increment("fleamarketfinder_auth_events_total", "Passkey and session events.", { event: "register" });
    return { user, cookie: this.sessionCookie(token) };
  }

  async finishAdminRegistration(response: RegistrationResponseJSON, req: Request) {
    const challenge = this.takeChallenge(req, ["admin_registration"]);
    if (!challenge.user_id || !challenge.email || !challenge.name) {
      throw new HttpError(400, "challenge_invalid", "Admin passkey setup could not be matched. Please try again.");
    }
    const info = await this.verifyRegistration(response, challenge);
    if (this.adminCount() > 0) {
      throw new HttpError(409, "admin_exists", "An administrator is already configured. Sign in with your admin passkey instead.");
    }
    if (this.getUserByEmail(challenge.email)) throw new HttpError(409, "email_in_use", "That email already has an account.");
    const now = nowIso();
    tx(this.db, () => {
      this.db
        .query("INSERT INTO users (id, email, name, role, created_at, updated_at) VALUES (?, ?, ?, 'admin', ?, ?)")
        .run(challenge.user_id!, challenge.email!.toLowerCase(), challenge.name!, now, now);
      this.insertCredential(challenge.user_id!, info, now);
    });
    const user = this.getUserById(challenge.user_id)!;
    const token = this.createSession(user.id, req.headers.get("user-agent") ?? "");
    this.metrics.increment("fleamarketfinder_auth_events_total", "Passkey and session events.", { event: "admin_register" });
    return { user, cookie: this.sessionCookie(token) };
  }

  async beginLogin(input: { email?: unknown } = {}) {
    const rawEmail = String(input.email ?? "").trim().toLowerCase();
    let user: UserRow | null = null;
    let credentials: CredentialRow[] = [];
    if (rawEmail) {
      // Optional email hint (used by API clients); the website signs in with a discoverable passkey.
      if (!isValidEmail(rawEmail)) throw new HttpError(400, "invalid_email", "Enter a valid email address.");
      user = this.getUserByEmail(rawEmail);
      credentials = user
        ? this.db.query<CredentialRow, [string]>("SELECT * FROM credentials WHERE user_id = ?").all(user.id)
        : [];
      if (!user || credentials.length === 0) {
        this.metrics.increment("fleamarketfinder_auth_events_total", "Passkey and session events.", { event: "login_failed" });
        throw new HttpError(404, "account_not_found", "No passkey account found for that email. Create one first.");
      }
    }
    const options = await generateAuthenticationOptions({
      rpID: this.config.rpId,
      ...(rawEmail
        ? {
            allowCredentials: credentials.map((credential) => ({
              id: credential.id,
              transports: JSON.parse(credential.transports || "[]") as string[],
            })),
          }
        : {}),
      userVerification: "preferred",
    });
    const challengeId = this.storeChallenge("authentication", options.challenge, { userId: user?.id ?? null, email: rawEmail || null });
    return { options, cookie: this.challengeCookie(challengeId) };
  }

  async finishLogin(response: AuthenticationResponseJSON, req: Request) {
    const challenge = this.takeChallenge(req, ["authentication"]);
    const credential =
      typeof response?.id === "string"
        ? this.db.query<CredentialRow, [string]>("SELECT * FROM credentials WHERE id = ?").get(response.id)
        : null;
    if (!credential || (challenge.user_id && credential.user_id !== challenge.user_id)) {
      this.metrics.increment("fleamarketfinder_auth_events_total", "Passkey and session events.", { event: "login_failed" });
      throw new HttpError(401, "passkey_verification_failed", "That passkey did not match this account.");
    }
    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge.challenge,
        expectedOrigin: this.config.baseUrl,
        expectedRPID: this.config.rpId,
        credential: {
          id: credential.id,
          publicKey: new Uint8Array(Buffer.from(credential.public_key, "base64url")),
          counter: credential.counter,
          transports: JSON.parse(credential.transports || "[]") as string[],
        },
        requireUserVerification: false,
      });
    } catch {
      this.metrics.increment("fleamarketfinder_auth_events_total", "Passkey and session events.", { event: "login_failed" });
      throw new HttpError(401, "passkey_verification_failed", "That passkey could not be verified. Please try again.");
    }
    if (!verification.verified) {
      this.metrics.increment("fleamarketfinder_auth_events_total", "Passkey and session events.", { event: "login_failed" });
      throw new HttpError(401, "passkey_verification_failed", "That passkey could not be verified. Please try again.");
    }
    const info = verification.authenticationInfo;
    this.db
      .query("UPDATE credentials SET counter = ?, last_used_at = ? WHERE id = ?")
      .run(info.newCounter, nowIso(), credential.id);
    const user = this.getUserById(credential.user_id)!;
    const token = this.createSession(user.id, req.headers.get("user-agent") ?? "");
    this.metrics.increment("fleamarketfinder_auth_events_total", "Passkey and session events.", { event: "login" });
    return { user, cookie: this.sessionCookie(token) };
  }
}
