import { cookies } from "next/headers";
import { createHmac, timingSafeEqual } from "crypto";
import { AUTH_COOKIE_NAME } from "@/lib/auth-constants";
import { AUTH_COOKIE_SECURE, getAuthSecret } from "@/lib/security-config";
import { prisma } from "@/lib/prisma";
import {
  isPasswordChangeDue,
  passwordChangeDueAt,
} from "@/lib/password-policy";

const SESSION_DAYS = 7;

type SessionPayload = {
  userId: string;
  email: string;
  role: string;
  sessionVersion: number;
  mustChangePassword?: boolean;
  passwordChangeDueAt?: number;
  exp: number;
};

function encodePayload(payload: SessionPayload) {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function signPayload(encodedPayload: string) {
  return createHmac("sha256", getAuthSecret())
    .update(encodedPayload)
    .digest("base64url");
}

export function createSessionToken(payload: Omit<SessionPayload, "exp">) {
  const exp = Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000;
  const encodedPayload = encodePayload({ ...payload, exp });
  const signature = signPayload(encodedPayload);

  return `${encodedPayload}.${signature}`;
}

export function verifySessionToken(
  token: string | undefined,
): SessionPayload | null {
  if (!token) {
    return null;
  }

  const [encodedPayload, signature, extra] = token.split(".");

  if (!encodedPayload || !signature || extra !== undefined) {
    return null;
  }

  const expectedSignature = signPayload(encodedPayload);
  const actual = Buffer.from(signature);
  const expected = Buffer.from(expectedSignature);

  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return null;
  }

  try {
    const payload = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8"),
    ) as SessionPayload;

    if (
      typeof payload.userId !== "string" ||
      !payload.userId ||
      typeof payload.email !== "string" ||
      !payload.email ||
      !Number.isSafeInteger(payload.sessionVersion) ||
      payload.sessionVersion < 0 ||
      typeof payload.exp !== "number" ||
      !Number.isFinite(payload.exp) ||
      payload.exp <= Date.now()
    ) {
      return null;
    }

    return payload;
  } catch {
    return null;
  }
}

export async function setAuthCookie(token: string) {
  const cookieStore = await cookies();

  cookieStore.set(AUTH_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: AUTH_COOKIE_SECURE,
    path: "/",
    maxAge: SESSION_DAYS * 24 * 60 * 60,
  });
}

export async function clearAuthCookie() {
  const cookieStore = await cookies();
  cookieStore.delete(AUTH_COOKIE_NAME);
}

export async function getCurrentUser(
  options: { allowPasswordChange?: boolean } = {},
) {
  const cookieStore = await cookies();
  const session = verifySessionToken(cookieStore.get(AUTH_COOKIE_NAME)?.value);

  if (!session) {
    return null;
  }

  const user = await prisma.user.findFirst({
    where: {
      id: session.userId,
      email: session.email,
      sessionVersion: session.sessionVersion,
      isActive: true,
    },
    select: {
      id: true,
      clinicId: true,
      name: true,
      email: true,
      role: true,
      sessionVersion: true,
      mustChangePassword: true,
      temporaryPasswordExpiresAt: true,
      passwordChangedAt: true,
      createdAt: true,
    },
  });
  if (
    user?.mustChangePassword &&
    (!options.allowPasswordChange ||
      !user.temporaryPasswordExpiresAt ||
      user.temporaryPasswordExpiresAt.getTime() <= Date.now())
  )
    return null;
  if (!user) return null;
  const passwordChangeRequired = isPasswordChangeDue(user);
  if (passwordChangeRequired && !options.allowPasswordChange) return null;
  return {
    ...user,
    passwordChangeRequired,
    passwordChangeDueAt: passwordChangeDueAt(user),
  };
}
