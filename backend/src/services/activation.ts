import crypto from 'crypto';
import type { db } from '@/db';
import { accountsTable } from '@/db/schema/accounts';
import { usersTable, userAuthTokensTable } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { renderTemplate, sendMail } from '@/services/mail';
import { logError } from '@/utils/logError';

/**
 * Inviting a person: admins, managers and staff get an inactive account
 * without a password and an activation link by email. Following the link they
 * set their own password (controllers/users/activate.ts).
 *
 * Used by the server-rendered pages and the React app (tRPC), so both create
 * accounts and links the same way.
 */

/** How long an activation link works. */
export const ACTIVATION_TOKEN_TTL_MS = 48 * 60 * 60 * 1000;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type ActivationToken = { token: string; expiresAt: Date };

export type InvitedPerson = {
  firstName: string;
  lastName: string;
  email: string;
  role: 'admin' | 'manager' | 'staff';
  estateId?: number;
};

function newActivationToken(now = Date.now()): ActivationToken {
  return { token: crypto.randomUUID(), expiresAt: new Date(now + ACTIVATION_TOKEN_TTL_MS) };
}

/**
 * Creates the user, an inactive account without a password and an activation
 * token. Run inside a transaction, so nothing is left behind if one step fails.
 */
export async function createInvitedUser(tx: Tx, person: InvitedPerson) {
  const { firstName, lastName, email, role, estateId } = person;
  const [user] = await tx.insert(usersTable).values({ firstName, lastName, role, estateId }).returning();
  await tx.insert(accountsTable).values({ userId: user.id, email, password: null, active: false });

  const activation = newActivationToken();
  await tx.insert(userAuthTokensTable).values({ userId: user.id, type: 'activation', ...activation });
  return { user, activation };
}

/** Replaces the user's tokens with a new activation token, so only the newest link works. */
export async function replaceActivationToken(tx: Tx, userId: number): Promise<ActivationToken> {
  const activation = newActivationToken();
  await tx.delete(userAuthTokensTable).where(eq(userAuthTokensTable.userId, userId));
  await tx.insert(userAuthTokensTable).values({ userId, type: 'activation', ...activation });
  return activation;
}

/**
 * Emails the activation link. A failure is logged, not thrown: the account
 * already exists and the link can be sent again from the user's page.
 */
export async function sendActivationEmail(
  recipient: { firstName: string; email: string },
  { token, expiresAt }: ActivationToken,
  baseUrl: string,
): Promise<void> {
  try {
    const html = await renderTemplate('activation', {
      firstName: recipient.firstName,
      activationLink: `${baseUrl}/activate/${token}`,
      year: new Date().getFullYear(),
      expiresAt,
    });
    await sendMail({ to: recipient.email, subject: 'Activate your Hunt Hub account', html });
  } catch (err) {
    logError('[email error] Failed to send activation email:', err);
  }
}
