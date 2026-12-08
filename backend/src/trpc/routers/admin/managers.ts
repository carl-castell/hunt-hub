import { TRPCError } from '@trpc/server'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/db'
import { usersTable } from '@/db/schema'
import { accountsTable } from '@/db/schema/accounts'
import { audit } from '@/services/audit'
import { replaceActivationToken, sendActivationEmail } from '@/services/activation'
import { getBaseUrl } from '@/utils/url'
import { adminProcedure, router } from '../../trpc'

export const adminManagersRouter = router({
  get: adminProcedure
    .input(z.object({ id: z.number() }))
    .query(async ({ input }) => {
      const [row] = await db
        .select({
          id:        usersTable.id,
          firstName: usersTable.firstName,
          lastName:  usersTable.lastName,
          role:      usersTable.role,
          estateId:  usersTable.estateId,
          email:     accountsTable.email,
          active:    accountsTable.active,
        })
        .from(usersTable)
        .innerJoin(accountsTable, eq(accountsTable.userId, usersTable.id))
        .where(eq(usersTable.id, input.id))
        .limit(1)
      if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'Manager not found.' })
      return row
    }),

  deactivate: adminProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input, ctx }) => {
      await db.update(accountsTable).set({ active: false }).where(eq(accountsTable.userId, input.id))
      await audit({ userId: ctx.user.id, event: 'user_deactivated', ip: ctx.ip, metadata: { targetUserId: input.id } })
      return { ok: true }
    }),

  sendActivationLink: adminProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const [row] = await db
        .select({ firstName: usersTable.firstName, email: accountsTable.email })
        .from(usersTable)
        .innerJoin(accountsTable, eq(accountsTable.userId, usersTable.id))
        .where(eq(usersTable.id, input.id))
        .limit(1)
      if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'Manager not found.' })

      const activation = await db.transaction((tx) => replaceActivationToken(tx, input.id))
      await audit({ userId: ctx.user.id, event: 'user_resend_activation', ip: ctx.ip, metadata: { targetUserId: input.id } })
      await sendActivationEmail(row, activation, getBaseUrl(ctx.req))

      return { ok: true }
    }),

  delete: adminProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const [row] = await db
        .select({ email: accountsTable.email })
        .from(usersTable)
        .leftJoin(accountsTable, eq(accountsTable.userId, usersTable.id))
        .where(eq(usersTable.id, input.id))
        .limit(1)
      if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'Manager not found.' })
      await db.delete(usersTable).where(eq(usersTable.id, input.id))
      await audit({ userId: ctx.user.id, event: 'user_deleted', ip: ctx.ip, metadata: { targetUserId: input.id, email: row.email } })
      return { ok: true }
    }),
})
