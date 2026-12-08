import { Request, Response } from 'express';
import { db } from '@/db';
import { createManagerSchema } from '@/schemas';
import { createInvitedUser, sendActivationEmail } from '@/services/activation';
import { getBaseUrl } from '@/utils/url';
import { logError } from '@/utils/logError';

export async function createManager(req: Request, res: Response) {
  try {
    const caller = req.session.user!;

    if (caller.role !== 'admin' && caller.role !== 'manager') {
      return res.status(403).send('Forbidden');
    }

    const result = createManagerSchema.safeParse(req.body);
    if (!result.success) {
      return res.status(400).send(result.error.issues[0].message);
    }

    const { firstName, lastName, email } = result.data;

    // Managers are always scoped to their own estate; admins may specify any estate.
    const estateId = caller.role === 'manager' ? caller.estateId! : Number(result.data.estateId);

    const { activation } = await db.transaction((tx) =>
      createInvitedUser(tx, { firstName, lastName, email, role: 'manager', estateId }),
    );
    await sendActivationEmail({ firstName, email }, activation, getBaseUrl(req));

    if (caller.role === 'manager') {
      return res.redirect('/manager/people');
    }

    res.redirect(`/admin/estates/${estateId}`);
  } catch (err) {
    logError('[error]', err);
    res.status(500).send('Server error');
  }
}
