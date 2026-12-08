import 'dotenv/config';
import nodemailer from 'nodemailer';
import mailgunTransport from 'nodemailer-mailgun-transport';
import ejs from 'ejs';
import path from 'path';

/**
 * Sending emails: Mailgun in production, a local SMTP catcher (Mailpit) with
 * MAIL_PROVIDER=local. The HTML comes from the EJS templates in src/mail-views.
 */

const provider = process.env.MAIL_PROVIDER ?? 'mailgun';

const transporter = provider === 'local'
  ? nodemailer.createTransport({ host: process.env.MAIL_HOST ?? 'localhost', port: 1025, secure: false })
  : nodemailer.createTransport(mailgunTransport({
      auth: {
        api_key: process.env.MAILGUN_API_KEY!,
        domain: process.env.MAILGUN_DOMAIN!,
      },
      host: process.env.MAILGUN_HOST,
    }));

/** Renders src/mail-views/<template>.ejs to HTML. */
export async function renderTemplate(template: string, data: Record<string, unknown>): Promise<string> {
  const templatePath = path.join(process.cwd(), 'src', 'mail-views', `${template}.ejs`);
  return ejs.renderFile(templatePath, data);
}

/** Sends one email from MAIL_FROM, shown with `fromName` (default "Hunt Hub"). Throws if the provider refuses it. */
export async function sendMail({ to, subject, html, fromName }: { to: string; subject: string; html: string; fromName?: string }) {
  return transporter.sendMail({
    from: `"${fromName ?? 'Hunt Hub'}" <${process.env.MAIL_FROM}>`,
    to,
    subject,
    html,
  });
}

export default transporter;
