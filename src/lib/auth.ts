import type { NextAuthOptions, Session } from "next-auth";
import CredentialsProvider from "next-auth/providers/credentials";
import bcrypt from "bcryptjs";
import { prisma } from "./prisma";
import { logAudit } from "./audit";
import { securityAlert } from "./security-alert";
import { decryptSecret } from "./encryption";
import { verifyTotp } from "./totp";
import type { AppRole } from "./roles";
import { isMembershipRole, refreshLogin, SessionRefused } from "./clinic-membership";

// In-process failed-login counter, used only to ALERT on likely brute force —
// NOT to hard-lock the account. A hard per-email lock would let anyone who
// knows an admin's email deny them access, so instead correct credentials
// always authenticate and we merely alert on-call at the threshold. bcrypt's
// per-attempt cost is the throttle.
const LOGIN_FAILS = new Map<string, { n: number; resetAt: number }>();
const MAX_LOGIN_FAILS = 8;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

function recordLoginFail(email: string): number {
  const now = Date.now();
  const cur = LOGIN_FAILS.get(email);
  if (!cur || now > cur.resetAt) {
    LOGIN_FAILS.set(email, { n: 1, resetAt: now + LOGIN_WINDOW_MS });
    return 1;
  }
  cur.n += 1;
  return cur.n;
}

/**
 * Session shape.
 *
 * A super-admin can "impersonate" a clinic. We store the clinicId they're
 * currently scoped to in the JWT so their view behaves like a clinic-admin
 * of that clinic, without losing the ability to step back out.
 *
 * Clinic staff (a clinic admin, provider or front desk) who work at several
 * clinics act in one at a time (the active clinic, picked in the clinic
 * switcher), with their role THERE as `role`/`originalRole` — see
 * src/lib/clinic-membership.ts.
 */
declare module "next-auth" {
  interface Session {
    user: {
      id: string;
      email: string;
      name?: string | null;
      // The role every guard checks: the role at the active clinic for a
      // clinic admin, provider or front desk; the stored role for everyone else.
      role: AppRole;
      // The HOME clinic and role (User.clinicId / User.role).
      clinicId: string | null;
      homeRole: AppRole;
      // The clinic in scope: the active clinic, or the impersonated clinic
      // for a super admin (then originalRole === "SUPER_ADMIN").
      effectiveClinicId: string | null;
      impersonating: boolean;
      originalRole: AppRole;
    };
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    uid?: string;
    // Home role and clinic.
    role?: AppRole;
    clinicId?: string | null;
    impersonatingClinicId?: string | null;
    // Clinic staff (admins, providers, front desk): the clinic they act in and their role
    // there. Re-checked against the database on every request.
    activeClinicId?: string | null;
    activeRole?: AppRole | null;
    // Set when this request couldn't read the login from the database: the
    // request gets no session, but the cookie (and this token) survive, and
    // the next request that can read it clears the flag.
    unverified?: boolean;
  }
}

export const authOptions: NextAuthOptions = {
  // 8-hour sessions (was the 30-day default) with a daily rolling refresh —
  // a stolen token expires the same workday rather than a month later.
  session: { strategy: "jwt", maxAge: 8 * 60 * 60, updateAge: 24 * 60 * 60 },
  pages: { signIn: "/login" },
  // A deactivated or deleted user's session being refused (SessionRefused,
  // thrown by the JWT callback) is expected, not a server fault: one warning
  // line. Everything else stays an error as NextAuth logs it. (A login that
  // couldn't be read never gets here: the JWT callback keeps that session and
  // refusing-request logs its own error.)
  logger: {
    error(code, metadata) {
      if (code === "JWT_SESSION_ERROR" && metadata instanceof SessionRefused && metadata.reason !== "unreadable") {
        console.warn(`[auth] session refused: ${metadata.reason}`);
        return;
      }
      console.error(`[next-auth][error][${code}]`, metadata);
    },
  },
  providers: [
    CredentialsProvider({
      name: "Email + Password",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
        totp: { label: "Authenticator code", type: "text" },
      },
      async authorize(credentials) {
        if (!credentials?.email || !credentials?.password) return null;
        const email = credentials.email.toLowerCase().trim();
        const user = await prisma.user.findUnique({ where: { email } });
        // Don't count unknown/inactive emails — that would let an attacker
        // trip alerts (and, previously, lock out) arbitrary addresses.
        if (!user || !user.isActive) return null;
        const ok = await bcrypt.compare(credentials.password, user.passwordHash);
        if (!ok) {
          const n = recordLoginFail(email);
          if (n === MAX_LOGIN_FAILS) {
            // Hit the threshold — alert on-call (correct creds still work).
            void securityAlert("auth.repeated_failures", {
              email,
              failures: n,
              windowMinutes: LOGIN_WINDOW_MS / 60000,
            });
          }
          return null;
        }
        // Second factor — ONLY enforced when the user has finished enrollment,
        // so anyone without MFA logs in unchanged. Defensive: a decrypt/verify
        // error fails closed for that MFA user, never for others.
        if (user.mfaEnabled && user.mfaSecret) {
          try {
            const secret = decryptSecret(user.mfaSecret, "MFA secret");
            if (!secret || !verifyTotp(secret, String(credentials.totp ?? ""))) {
              recordLoginFail(email);
              return null;
            }
          } catch (e) {
            // An unreadable/unusable secret locks this account out until an
            // operator resets it — still fail closed, but say so loudly rather
            // than letting it look like the user keeps mistyping their code.
            console.error(
              `[auth] MFA secret for ${email} is unusable — login is blocked ` +
                `until it is reset (scripts/reset-admin-password.ts --clear-mfa):`,
              e,
            );
            void securityAlert("auth.mfa_secret_unreadable", { email });
            return null;
          }
        }
        LOGIN_FAILS.delete(email); // success resets the counter
        return {
          id: user.id,
          email: user.email,
          name: user.name ?? undefined,
          role: user.role as AppRole,
          clinicId: user.clinicId,
          lastClinicId: user.lastClinicId,
        } as never;
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user, trigger, session }) {
      // Where clinic staff start: their last clinic, if they
      // still work there (checked in refreshLogin).
      let startAt: string | null | undefined;
      if (user) {
        const u = user as unknown as {
          id: string;
          role: AppRole;
          clinicId: string | null;
          lastClinicId?: string | null;
        };
        token.uid = u.id;
        token.role = u.role;
        token.clinicId = u.clinicId;
        token.impersonatingClinicId = null;
        token.activeClinicId = null;
        token.activeRole = null;
        startAt = u.lastClinicId ?? null;
      }
      let switchTo: unknown;
      if (trigger === "update" && session && typeof session === "object") {
        // Super admins: `update({ impersonatingClinicId })` starts or stops
        // impersonating (the start route checked and logged it).
        if ("impersonatingClinicId" in session && token.role === "SUPER_ADMIN") {
          token.impersonatingClinicId =
            (session as { impersonatingClinicId?: string | null })
              .impersonatingClinicId ?? null;
        }
        // Clinic staff: `update({ clinicId })` from the clinic
        // switcher. Only a request; refreshLogin decides.
        if ("clinicId" in session) {
          switchTo = (session as { clinicId?: unknown }).clinicId;
        }
      }
      // Every request, every role: the user must still be active, and the role,
      // home clinic and active clinic come from the database now. Throws
      // (the request is signed out) when not, or when it can't be read.
      // A database blip refuses only this request: no session now (routes
      // 401, pages /login), but the token isn't thrown away, so the user
      // isn't logged out. Only a positive answer (inactive, deleted) throws,
      // which signs them out and clears the cookie.
      try {
        await refreshLogin(token, { switchTo, startAt });
      } catch (e) {
        if (!(e instanceof SessionRefused) || e.reason !== "unreadable") throw e;
        token.unverified = true;
        return token;
      }
      delete token.unverified;
      return token;
    },
    async session({ session, token }): Promise<Session> {
      // Couldn't check the login this request: answer "no session" (an empty
      // body is what getServerSession and the client read as signed out),
      // while the cookie keeps the token for the next request.
      if (token.unverified) return {} as Session;
      const homeRole = (token.role as AppRole) || "CLINIC_ADMIN";
      const ownClinicId = (token.clinicId as string | null) ?? null;
      // Clinic staff act in their active clinic with their
      // role there; the jwt callback just checked both against the database.
      const clinicUser = isMembershipRole(homeRole);
      const role: AppRole =
        clinicUser && isMembershipRole(token.activeRole) ? token.activeRole : homeRole;
      const activeClinicId =
        clinicUser && token.activeClinicId ? token.activeClinicId : ownClinicId;
      const impersonating =
        homeRole === "SUPER_ADMIN" && !!token.impersonatingClinicId;
      session.user = {
        id: (token.uid as string) || "",
        email: session.user?.email || "",
        name: session.user?.name,
        role,
        clinicId: ownClinicId,
        homeRole,
        effectiveClinicId: impersonating
          ? (token.impersonatingClinicId as string)
          : activeClinicId,
        impersonating,
        originalRole: role,
      };
      return session;
    },
  },
  events: {
    async signIn({ user }) {
      await logAudit({
        actorId: (user as { id?: string })?.id ?? null,
        actorRole: (user as { role?: string })?.role ?? null,
        clinicId: (user as { clinicId?: string | null })?.clinicId ?? null,
        action: "auth.login",
        targetType: "User",
        targetId: (user as { id?: string })?.id ?? null,
      });
    },
    async signOut({ token }) {
      await logAudit({
        actorId: (token?.uid as string) ?? null,
        actorRole: (token?.role as string) ?? null,
        action: "auth.logout",
        targetType: "User",
        targetId: (token?.uid as string) ?? null,
      });
    },
  },
};

export async function hashPassword(pw: string): Promise<string> {
  return bcrypt.hash(pw, 10);
}
