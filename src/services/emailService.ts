import { config } from '../config';
import { logger } from '../utils/logger';
import { emailLayout, sendEmail } from './notifications/mailer';

/** Account emails. Delivery goes through the shared mailer (Resend, SMTP, or log). */
class EmailService {
  private async send(email: string, subject: string, title: string, body: string, label: string, url: string): Promise<void> {
    const result = await sendEmail({ to: email, subject, html: emailLayout({ title, bodyHtml: body, actionLabel: label, actionPath: url, footer: 'If you did not expect this email, you can ignore it.' }) });
    if (result.error) throw new Error(`Email could not be sent: ${result.error}`);
    logger.info(`${subject} email ${result.delivered ? 'sent' : 'not sent (no email provider)'}`);
  }

  async sendWelcome(email: string, passwordSetToken: string): Promise<void> {
    await this.send(email, 'Welcome to Clinic Engine — set your password', 'Welcome to Clinic Engine',
      '<p>Your clinic dashboard is ready. Set your password to sign in.</p><p>This link expires in 24 hours.</p>',
      'Set my password', `${config.FRONTEND_URL}/set-password?token=${encodeURIComponent(passwordSetToken)}`);
  }

  async sendMagicLink(email: string, token: string): Promise<void> {
    await this.send(email, 'Clinic Engine — your sign-in link', 'Sign in to Clinic Engine',
      '<p>Use the button below to sign in. The link works once and expires in 15 minutes.</p>',
      'Sign in', `${config.FRONTEND_URL}/magic-login?token=${encodeURIComponent(token)}`);
  }

  async sendPasswordReset(email: string, token: string): Promise<void> {
    await this.send(email, 'Clinic Engine — password reset', 'Reset your password',
      '<p>Use the button below to choose a new password. The link expires in 1 hour.</p>',
      'Reset password', `${config.FRONTEND_URL}/reset-password?token=${encodeURIComponent(token)}`);
  }
}

export const emailService = new EmailService();
