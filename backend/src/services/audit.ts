import { db } from '@/db';
import { auditLogsTable } from '@/db/schema';
import { logError } from '@/utils/logError';

/**
 * The audit log: who did what security-relevant thing, when and from where.
 * Writing it never fails the caller's action (see `audit`).
 */

type AuditEvent =
  | 'login'
  | 'failed_login'
  | 'logout'
  | 'account_activated'
  | 'account_locked'
  | 'user_created'
  | 'user_deleted'
  | 'user_deactivated'
  | 'user_reactivated'
  | 'user_resend_activation'
  | 'estate_created'
  | 'estate_renamed'
  | 'estate_deleted'
  | 'invitation_email_sent'
  | 'hibp_service_error'
  | 'failed_totp'
  | 'totp_setup'
  | 'backup_code_used'
  | 'failed_backup_code'
  | 'password_changed'
  | 'license_uploaded'
  | 'license_deleted'
  | 'certificate_uploaded'
  | 'certificate_deleted'
  | 'license_checked'
  | 'certificate_checked'
  | 'document_rejected'
  | 'geofile_uploaded'
  | 'geofile_deleted'
  | 'area_deleted'
  | 'area_created'
  | 'area_updated'
  | 'stand_created'
  | 'stand_updated'
  | 'stand_deleted'
  | 'event_created'
  | 'event_updated'
  | 'event_deleted'
  | 'invitation_reminder_sent'
  | 'wfs_token_generated'
  | 'wfs_token_deleted'
  | 'bucket_file_access';

interface AuditOptions {
  userId?: number | null;
  event: AuditEvent;
  ip?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Records an audit event. A failed write is logged, not thrown: an outage of
 * the audit table must not block logins or the change that was audited.
 */
export async function audit({ userId, event, ip, metadata }: AuditOptions) {
  try {
    await db.insert(auditLogsTable).values({
      userId: userId ?? null,
      event,
      ip,
      metadata: metadata ?? null,
    });
  } catch (err) {
    logError('[audit error]', err);
  }
}
