import { eq } from 'drizzle-orm'
import type { DbExecutor } from '../Data/AppDbContext'
import { roles, users } from '../Data/schema'

const CeoRole = 'CEO'
const AdministratorRole = 'Administrator'

/**
 * The role written into a record. An Administrator working as the CEO makes the CEO's decisions, but every record
 * they make says Administrator, never CEO. Any other actor's role is recorded as it is.
 */
export async function recordedRoleAsync(executor: DbExecutor, actorUserId: number, actorRole: string): Promise<string> {
  if (actorRole !== CeoRole) return actorRole
  const [row] = await executor
    .select({ role: roles.roleName })
    .from(users)
    .innerJoin(roles, eq(users.roleId, roles.id))
    .where(eq(users.id, actorUserId))
    .limit(1)
  return row?.role === AdministratorRole ? AdministratorRole : actorRole
}

/** The same event values with the role it must be recorded under. */
export async function withRecordedRole<T extends { actorUserId: number; actorRole: string }>(executor: DbExecutor, values: T): Promise<T> {
  return { ...values, actorRole: await recordedRoleAsync(executor, values.actorUserId, values.actorRole) }
}
