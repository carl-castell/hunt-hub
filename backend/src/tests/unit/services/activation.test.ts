import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockSendMail, mockRenderTemplate, mockLogError } = vi.hoisted(() => ({
  mockSendMail: vi.fn(),
  mockRenderTemplate: vi.fn(),
  mockLogError: vi.fn(),
}));

vi.mock('@/db', () => ({ db: {} }));
vi.mock('@/services/mail', () => ({ sendMail: mockSendMail, renderTemplate: mockRenderTemplate }));
vi.mock('@/utils/logError', () => ({ logError: mockLogError }));

import { ACTIVATION_TOKEN_TTL_MS, createInvitedUser, replaceActivationToken, sendActivationEmail } from '@/services/activation';

/** A transaction whose insert/delete chains record the values they get. */
function mockTx(createdUser = { id: 7 }) {
  const inserted: Record<string, unknown>[] = [];
  const tx = {
    insert: vi.fn(() => ({
      values: vi.fn((values: Record<string, unknown>) => {
        inserted.push(values);
        return { returning: vi.fn().mockResolvedValue([createdUser]) };
      }),
    })),
    delete: vi.fn(() => ({ where: vi.fn() })),
  };
  return { tx: tx as any, inserted };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockRenderTemplate.mockResolvedValue('<html>');
  mockSendMail.mockResolvedValue(undefined);
});

describe('createInvitedUser', () => {
  it('creates an inactive account without a password and a 48-hour activation token', async () => {
    const { tx, inserted } = mockTx();
    const before = Date.now();

    const { user, activation } = await createInvitedUser(tx, {
      firstName: 'Jane', lastName: 'Smith', email: 'jane@example.com', role: 'staff', estateId: 5,
    });

    expect(user.id).toBe(7);
    expect(inserted[1]).toEqual({ userId: 7, email: 'jane@example.com', password: null, active: false });
    expect(inserted[2]).toMatchObject({ userId: 7, type: 'activation', token: activation.token });
    expect(activation.expiresAt.getTime()).toBeGreaterThanOrEqual(before + ACTIVATION_TOKEN_TTL_MS);
    expect(ACTIVATION_TOKEN_TTL_MS).toBe(48 * 60 * 60 * 1000);
  });
});

describe('replaceActivationToken', () => {
  it('deletes the old tokens before storing a new one', async () => {
    const { tx, inserted } = mockTx();

    const activation = await replaceActivationToken(tx, 7);

    expect(tx.delete).toHaveBeenCalledBefore(tx.insert);
    expect(inserted[0]).toMatchObject({ userId: 7, type: 'activation', token: activation.token });
  });
});

describe('sendActivationEmail', () => {
  const activation = { token: 'abc', expiresAt: new Date('2026-12-10T12:00:00Z') };

  it('emails the activation link', async () => {
    await sendActivationEmail({ firstName: 'Jane', email: 'jane@example.com' }, activation, 'https://example.com');

    expect(mockRenderTemplate).toHaveBeenCalledWith('activation', expect.objectContaining({
      firstName: 'Jane', activationLink: 'https://example.com/activate/abc',
    }));
    expect(mockSendMail).toHaveBeenCalledWith(expect.objectContaining({ to: 'jane@example.com' }));
  });

  it('logs a failed email instead of throwing', async () => {
    mockSendMail.mockRejectedValueOnce(new Error('SMTP down'));

    await expect(sendActivationEmail({ firstName: 'Jane', email: 'jane@example.com' }, activation, 'https://example.com'))
      .resolves.toBeUndefined();
    expect(mockLogError).toHaveBeenCalled();
  });
});
