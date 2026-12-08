import { eq } from 'drizzle-orm'
import { db } from '@/db'

import { usersTable } from '@/db/schema'
import { accountsTable } from '@/db/schema/accounts'
import { audit } from '@/services/audit'
import { createInvitedUser } from '@/services/activation'
import { createAdminSchema } from '@/schemas'
import { adminProcedure, router } from '../../trpc'

export const adminSettingsRouter = router({
  listAdmins: adminProcedure.query(async () => {
    return db
      .select({
        id:        usersTable.id,
        firstName: usersTable.firstName,
        lastName:  usersTable.lastName,
        email:     accountsTable.email,
        active:    accountsTable.active,
      })
      .from(usersTable)
      .innerJoin(accountsTable, eq(accountsTable.userId, usersTable.id))
      .where(eq(usersTable.role, 'admin'))
      .orderBy(usersTable.firstName)
  }),

  createAdmin: adminProcedure
    .input(createAdminSchema)
    .mutation(async ({ input, ctx }) => {
      const { firstName, lastName, email } = input
      await db.transaction((tx) => createInvitedUser(tx, { firstName, lastName, email, role: 'admin' }))

      await audit({ userId: ctx.user.id, event: 'user_created', ip: ctx.ip, metadata: { email: input.email, role: 'admin' } })
      return { ok: true }
    }),
})
