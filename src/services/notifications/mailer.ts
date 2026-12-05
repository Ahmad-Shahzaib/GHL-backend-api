import nodemailer, { Transporter } from 'nodemailer';
import { config } from '../../config';
import { logger } from '../../utils/logger';

/**
 * One way to send email (M4.5). Provider order: Resend (RESEND_API_KEY) → SMTP (SMTP_HOST) → log only.
 * Every caller goes through `sendEmail`, so switching provider is an env change.
 */
export interface EmailMessage { to: string | string[]; subject: string; html: string; text?: string; replyTo?: string }
export interface SendResult { delivered: boolean; provider: 'resend' | 'smtp' | 'log'; id?: string; error?: string }

type Fetch = typeof fetch;
let fetchImpl: Fetch = (...args) => fetch(...args);
let smtp: Transporter | null = null;

/** Tests swap the network out. */
export function setMailerFetch(f: Fetch | null): void { fetchImpl = f ?? ((...args) => fetch(...args)); }

function smtpTransport(): Transporter {
  smtp ??= nodemailer.createTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure: config.SMTP_PORT === 465,
    auth: { user: config.SMTP_USER, pass: config.SMTP_PASS },
  });
  return smtp;
}

export function emailProvider(): SendResult['provider'] {
  if (config.RESEND_API_KEY) return 'resend';
  if (config.SMTP_HOST && config.NODE_ENV !== 'test') return 'smtp';
  return 'log';
}

export async function sendEmail(msg: EmailMessage): Promise<SendResult> {
  const to = Array.isArray(msg.to) ? msg.to : [msg.to];
  const text = msg.text ?? htmlToText(msg.html);
  const provider = emailProvider();
  try {
    if (provider === 'resend') {
      const res = await fetchImpl('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: config.EMAIL_FROM, to, subject: msg.subject, html: msg.html, text, reply_to: msg.replyTo }),
      });
      const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
      if (!res.ok) throw new Error(body.message || `Resend returned ${res.status}`);
      return { delivered: true, provider, id: body.id };
    }
    if (provider === 'smtp') {
      const info = await smtpTransport().sendMail({ from: config.EMAIL_FROM, to, subject: msg.subject, html: msg.html, text, replyTo: msg.replyTo });
      return { delivered: true, provider, id: info.messageId };
    }
    logger.info('Email not sent (no provider configured)', { to: to.length, subject: msg.subject });
    return { delivered: false, provider };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn('Email delivery failed', { provider, subject: msg.subject, error: message });
    return { delivered: false, provider, error: message };
  }
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

function htmlToText(html: string): string {
  return html.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|h\d|li|tr)>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\n{3,}/g, '\n\n').trim();
}

/** Branded wrapper. `bodyHtml` must already be escaped. Links are made absolute against FRONTEND_URL. */
export function emailLayout(opts: { title: string; bodyHtml: string; actionLabel?: string; actionPath?: string | null; footer?: string }): string {
  const url = opts.actionPath ? (/^https?:\/\//.test(opts.actionPath) ? opts.actionPath : `${config.FRONTEND_URL.replace(/\/$/, '')}${opts.actionPath}`) : null;
  return `<!doctype html><html><body style="margin:0;background:#f4f4f5;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#18181b">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 12px">
<table role="presentation" width="100%" style="max-width:560px;background:#fff;border-radius:14px;border:1px solid #e4e4e7" cellpadding="0" cellspacing="0">
<tr><td style="padding:22px 28px;border-bottom:1px solid #f4f4f5;font-size:13px;letter-spacing:.12em;text-transform:uppercase;color:#a07d3b;font-weight:700">Adgenix Clinic Engine</td></tr>
<tr><td style="padding:26px 28px"><h1 style="margin:0 0 14px;font-size:20px;font-weight:600">${escapeHtml(opts.title)}</h1>
<div style="font-size:14px;line-height:1.6;color:#3f3f46">${opts.bodyHtml}</div>
${url ? `<p style="margin:24px 0 0"><a href="${escapeHtml(url)}" style="background:#c9a96e;color:#18181b;padding:11px 20px;border-radius:8px;text-decoration:none;font-weight:600;font-size:14px;display:inline-block">${escapeHtml(opts.actionLabel || 'Open')}</a></p>` : ''}
</td></tr>
<tr><td style="padding:16px 28px;border-top:1px solid #f4f4f5;font-size:12px;color:#a1a1aa">${escapeHtml(opts.footer || 'You receive this because of your notification settings in Clinic Engine.')}</td></tr>
</table></td></tr></table></body></html>`;
}
