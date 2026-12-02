import { db as getDb } from './server';

export interface SendApprovalEmailOptions {
  candidateEmail: string;
  candidateName: string;
  jobTitle: string;
  company: string;
  applicationId: string;
}

export interface SendOtpEmailOptions {
  candidateEmail: string;
  candidateName: string;
  otp: string;
}

export interface EmailResult {
  success: boolean;
  delivered: boolean;
  emailId: string;
  recipient: string;
  provider: 'resend' | 'brevo' | 'sendgrid' | 'outbox';
  error?: string;
}

interface EmailProviderConfig {
  resendApiKey?: string;
  resendFrom: string;
  brevoApiKey?: string;
  brevoFromEmail: string;
  brevoFromName: string;
  sendgridApiKey?: string;
  sendgridFromEmail: string;
}

function getEnvValue(key: string): string | undefined {
  if (typeof process !== 'undefined' && process.env?.[key]) {
    const val = String(process.env[key]).trim();
    if (val) return val;
  }
  return undefined;
}

export function getEmailProviderConfig(): EmailProviderConfig {
  return {
    resendApiKey: getEnvValue('RESEND_API_KEY'),
    resendFrom: getEnvValue('RESEND_FROM_EMAIL') || getEnvValue('EMAIL_FROM') || 'HireEase Services <onboarding@resend.dev>',
    brevoApiKey: getEnvValue('BREVO_API_KEY'),
    brevoFromEmail: getEnvValue('BREVO_FROM_EMAIL') || getEnvValue('EMAIL_FROM') || 'noreply@hireeaseservices.in',
    brevoFromName: getEnvValue('BREVO_FROM_NAME') || 'HireEase Services',
    sendgridApiKey: getEnvValue('SENDGRID_API_KEY'),
    sendgridFromEmail: getEnvValue('SENDGRID_FROM_EMAIL') || getEnvValue('EMAIL_FROM') || 'noreply@hireeaseservices.in'
  };
}

export function isLiveEmailConfigured(): boolean {
  const cfg = getEmailProviderConfig();
  return Boolean(
    (cfg.resendApiKey && cfg.resendApiKey.startsWith('re_')) ||
    cfg.brevoApiKey ||
    cfg.sendgridApiKey
  );
}

async function dispatchEmail({
  emailId,
  recipientEmail,
  recipientName,
  subject,
  htmlContent,
  textContent
}: {
  emailId: string;
  recipientEmail: string;
  recipientName: string;
  subject: string;
  htmlContent: string;
  textContent: string;
}): Promise<EmailResult> {
  const d = getDb();
  const now = new Date().toISOString();
  const cfg = getEmailProviderConfig();

  let provider: EmailResult['provider'] = 'outbox';
  let delivered = false;
  let deliveryStatus = 'logged_outbox';
  let errorMsg: string | undefined;

  if (cfg.resendApiKey && cfg.resendApiKey.startsWith('re_')) {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${cfg.resendApiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: cfg.resendFrom,
          to: [recipientEmail],
          subject,
          html: htmlContent,
          text: textContent
        })
      });

      if (res.ok) {
        provider = 'resend';
        delivered = true;
        deliveryStatus = 'sent';
      } else {
        const errJson: any = await res.json().catch(() => ({}));
        errorMsg = errJson?.message || errJson?.error || `Resend returned status ${res.status}`;
        console.warn('Resend API error:', errJson);
      }
    } catch (err: any) {
      errorMsg = err?.message || 'Resend network error';
      console.warn('Resend delivery exception:', errorMsg);
    }
  } else if (cfg.brevoApiKey) {
    try {
      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': cfg.brevoApiKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          sender: { name: cfg.brevoFromName, email: cfg.brevoFromEmail },
          to: [{ email: recipientEmail, name: recipientName }],
          subject,
          htmlContent,
          textContent
        })
      });

      if (res.ok) {
        provider = 'brevo';
        delivered = true;
        deliveryStatus = 'sent';
      } else {
        const errJson: any = await res.json().catch(() => ({}));
        errorMsg = errJson?.message || `Brevo returned status ${res.status}`;
        console.warn('Brevo API error:', errJson);
      }
    } catch (err: any) {
      errorMsg = err?.message || 'Brevo network error';
      console.warn('Brevo delivery exception:', errorMsg);
    }
  } else if (cfg.sendgridApiKey) {
    try {
      const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${cfg.sendgridApiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: recipientEmail, name: recipientName }] }],
          from: { email: cfg.sendgridFromEmail, name: 'HireEase Services' },
          subject,
          content: [
            { type: 'text/plain', value: textContent },
            { type: 'text/html', value: htmlContent }
          ]
        })
      });

      if (res.ok) {
        provider = 'sendgrid';
        delivered = true;
        deliveryStatus = 'sent';
      } else {
        const errText = await res.text().catch(() => '');
        errorMsg = errText || `SendGrid returned status ${res.status}`;
        console.warn('SendGrid API error:', errorMsg);
      }
    } catch (err: any) {
      errorMsg = err?.message || 'SendGrid network error';
      console.warn('SendGrid delivery exception:', errorMsg);
    }
  }

  try {
    await d.prepare(`
      INSERT INTO outbox_emails (id, recipient_email, recipient_name, subject, text_content, html_content, status, sent_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      emailId,
      recipientEmail,
      recipientName,
      subject,
      textContent,
      htmlContent,
      deliveryStatus,
      now
    ).run();
  } catch (err) {
    console.warn('Could not persist outbox_emails record:', err);
  }

  return {
    success: true,
    delivered,
    emailId,
    recipient: recipientEmail,
    provider,
    error: errorMsg
  };
}

/**
 * Safely escape dynamic variables before injecting into HTML email templates
 */
export function escapeHtml(str: string | null | undefined): string {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Generate branded HireEase candidate selection email HTML
 */
export function buildApprovalEmailHtml({
  candidateName,
  jobTitle,
  company,
  applicationId
}: {
  candidateName: string;
  jobTitle: string;
  company: string;
  applicationId: string;
}): string {
  const safeName = escapeHtml(candidateName);
  const safeJobTitle = escapeHtml(jobTitle);
  const safeCompany = escapeHtml(company);
  const safeAppId = escapeHtml(applicationId);
  const currentYear = new Date().getFullYear();
  const refCode = safeAppId.slice(0, 8).toUpperCase();

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Your HireEase Application has been Approved</title>
</head>
<body style="margin: 0; padding: 24px; background-color: #050914; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #f0f4fc;">
  <table width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width: 600px; margin: 0 auto; background-color: #0b1329; border-radius: 14px; border: 1px solid #1a2744; overflow: hidden;">
    <!-- Header -->
    <tr>
      <td style="padding: 32px 32px 24px 32px; border-bottom: 1px solid #162444; background: linear-gradient(135deg, rgba(56, 189, 248, 0.08) 0%, rgba(168, 85, 247, 0.05) 100%);">
        <table width="100%" border="0" cellspacing="0" cellpadding="0">
          <tr>
            <td>
              <h1 style="margin: 0; font-size: 24px; font-weight: 800; letter-spacing: -0.5px; color: #ffffff;">
                Hire<span style="color: #38bdf8;">Ease</span> <span style="font-size: 14px; font-weight: 500; color: #94a3b8; text-transform: uppercase; letter-spacing: 1.5px; display: block; margin-top: 4px;">Services</span>
              </h1>
            </td>
            <td align="right">
              <span style="display: inline-block; background-color: rgba(34, 197, 94, 0.15); color: #4ade80; border: 1px solid rgba(34, 197, 94, 0.3); padding: 5px 12px; border-radius: 9999px; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px;">
                Application Approved
              </span>
            </td>
          </tr>
        </table>
      </td>
    </tr>

    <!-- Body Content -->
    <tr>
      <td style="padding: 32px;">
        <h2 style="margin: 0 0 16px 0; font-size: 20px; font-weight: 700; color: #ffffff;">
          Congratulations, ${safeName}!
        </h2>

        <p style="margin: 0 0 16px 0; font-size: 15px; line-height: 1.6; color: #cbd5e1;">
          We are pleased to inform you that your application for the position of
          <strong style="color: #38bdf8;">${safeJobTitle}</strong> at
          <strong style="color: #ffffff;">${safeCompany}</strong> has been reviewed and officially <strong style="color: #4ade80;">APPROVED</strong> by our recruitment leadership team.
        </p>

        <!-- Role Highlights Card -->
        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="margin: 24px 0; background-color: #070d1e; border: 1px solid #1a2744; border-radius: 10px;">
          <tr>
            <td style="padding: 20px;">
              <p style="margin: 0 0 6px 0; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 1px; color: #94a3b8;">
                APPLICATION DETAILS
              </p>
              <p style="margin: 0 0 4px 0; font-size: 16px; font-weight: 700; color: #ffffff;">
                ${safeJobTitle}
              </p>
              <p style="margin: 0; font-size: 14px; color: #38bdf8;">
                ${safeCompany} · Ref #${refCode}
              </p>
            </td>
          </tr>
        </table>

        <!-- Next Steps -->
        <div style="background-color: rgba(56, 189, 248, 0.05); border-left: 4px solid #38bdf8; border-radius: 4px; padding: 16px; margin: 24px 0;">
          <h3 style="margin: 0 0 8px 0; font-size: 14px; font-weight: 700; color: #38bdf8; text-transform: uppercase; letter-spacing: 0.5px;">
            What Happens Next:
          </h3>
          <ul style="margin: 0; padding-left: 20px; font-size: 14px; line-height: 1.6; color: #cbd5e1;">
            <li>Our partner recruiter will contact you within <strong>24–48 hours</strong> to coordinate your upcoming interview schedule.</li>
            <li>Keep your contact details and availability up to date on your profile.</li>
            <li>You can review this application anytime in your candidate space.</li>
          </ul>
        </div>

        <table border="0" cellspacing="0" cellpadding="0" style="margin-top: 32px;">
          <tr>
            <td align="center" style="border-radius: 8px; background: linear-gradient(135deg, #0284c7 0%, #2563eb 100%);">
              <a href="http://localhost:5173/dashboard" target="_blank" style="display: inline-block; padding: 12px 28px; font-size: 14px; font-weight: 600; color: #ffffff; text-decoration: none; border-radius: 8px;">
                View Candidate Dashboard →
              </a>
            </td>
          </tr>
        </table>
      </td>
    </tr>

    <!-- Footer -->
    <tr>
      <td style="padding: 24px 32px; background-color: #060b18; border-top: 1px solid #162444; font-size: 12px; color: #64748b; line-height: 1.6;">
        <p style="margin: 0 0 6px 0;">
          © ${currentYear} HireEase Services. Human talent · AI possibilities.
        </p>
        <p style="margin: 0;">
          This message was sent automatically regarding your application ref #${refCode}.
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/**
 * Dispatches candidate approval email and logs to SQLite outbox
 */
export async function sendCandidateApprovalEmail({
  candidateEmail,
  candidateName,
  jobTitle,
  company,
  applicationId
}: SendApprovalEmailOptions): Promise<EmailResult> {
  const emailId = 'eml_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  const subject = `🎉 Congratulations! Your application for ${jobTitle} at ${company} has been approved`;
  const htmlContent = buildApprovalEmailHtml({
    candidateName,
    jobTitle,
    company,
    applicationId
  });
  const textContent = `Congratulations ${candidateName}!\n\nYour application for ${jobTitle} at ${company} has been approved by the HireEase Recruitment Team.\n\nNext Steps:\nOur talent recruiter will reach out within 24-48 hours with interview coordinates.\n\nTrack your progress at: http://localhost:5173/dashboard\n\nRef: #${applicationId.slice(0, 8).toUpperCase()}\n\nHireEase Services`;

  const result = await dispatchEmail({
    emailId,
    recipientEmail: candidateEmail,
    recipientName: candidateName,
    subject,
    htmlContent,
    textContent
  });

  console.log(`[HireEase Email] Approval email to ${candidateEmail} (${result.provider}, delivered=${result.delivered})`);
  return result;
}

/**
 * Generate branded HireEase OTP email HTML
 */
export function buildOtpEmailHtml({
  candidateName,
  otp
}: {
  candidateName: string;
  otp: string;
}): string {
  const safeName = escapeHtml(candidateName);
  const safeOtp = escapeHtml(otp);
  const currentYear = new Date().getFullYear();

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Your HireEase Verification Code</title>
</head>
<body style="margin: 0; padding: 24px; background-color: #050914; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #f0f4fc;">
  <table width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width: 560px; margin: 0 auto; background-color: #0b1329; border-radius: 14px; border: 1px solid #1a2744; overflow: hidden;">
    <!-- Header -->
    <tr>
      <td style="padding: 28px 32px 20px 32px; border-bottom: 1px solid #162444; background: linear-gradient(135deg, rgba(56, 189, 248, 0.08) 0%, rgba(168, 85, 247, 0.05) 100%);">
        <table width="100%" border="0" cellspacing="0" cellpadding="0">
          <tr>
            <td>
              <h1 style="margin: 0; font-size: 22px; font-weight: 800; color: #ffffff;">
                Hire<span style="color: #38bdf8;">Ease</span> <span style="font-size: 13px; font-weight: 500; color: #94a3b8; text-transform: uppercase; letter-spacing: 1.5px; display: block; margin-top: 3px;">Services</span>
              </h1>
            </td>
            <td align="right">
              <span style="display: inline-block; background-color: rgba(56, 189, 248, 0.15); color: #38bdf8; border: 1px solid rgba(56, 189, 248, 0.3); padding: 5px 12px; border-radius: 9999px; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px;">
                Candidate Verification
              </span>
            </td>
          </tr>
        </table>
      </td>
    </tr>

    <!-- Body -->
    <tr>
      <td style="padding: 32px;">
        <h2 style="margin: 0 0 12px 0; font-size: 20px; font-weight: 700; color: #ffffff;">
          Verify Your Candidate Account
        </h2>
        <p style="margin: 0 0 20px 0; font-size: 15px; line-height: 1.6; color: #cbd5e1;">
          Hello <strong>${safeName}</strong>,<br/>
          Welcome to HireEase Services! Please use the 6-digit verification code below to verify your email and activate your candidate profile:
        </p>

        <!-- OTP Code Box -->
        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="margin: 24px 0; background-color: #070d1e; border: 1px solid #1e293b; border-radius: 12px;">
          <tr>
            <td align="center" style="padding: 24px;">
              <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 2px; color: #94a3b8; margin-bottom: 8px;">
                VERIFICATION CODE
              </div>
              <div style="font-family: 'SF Mono', Monaco, Consolas, monospace; font-size: 38px; font-weight: 800; letter-spacing: 8px; color: #38bdf8; padding: 4px 0;">
                ${safeOtp}
              </div>
              <div style="font-size: 12px; color: #64748b; margin-top: 8px;">
                Valid for 15 minutes · Do not share with anyone
              </div>
            </td>
          </tr>
        </table>

        <p style="margin: 0; font-size: 13px; line-height: 1.6; color: #94a3b8;">
          If you did not initiate this candidate registration, you can safely ignore this email.
        </p>
      </td>
    </tr>

    <!-- Footer -->
    <tr>
      <td style="padding: 20px 32px; background-color: #060b18; border-top: 1px solid #162444; font-size: 12px; color: #64748b; line-height: 1.6;">
        © ${currentYear} HireEase Services · Human talent. AI possibilities.
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/**
 * Dispatches 6-digit email OTP verification code to candidate
 */
export async function sendOtpVerificationEmail({
  candidateEmail,
  candidateName,
  otp
}: SendOtpEmailOptions): Promise<EmailResult> {
  const emailId = 'eml_otp_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);
  const subject = `Your HireEase Verification Code: ${otp}`;
  const htmlContent = buildOtpEmailHtml({ candidateName, otp });
  const textContent = `Hello ${candidateName},\n\nYour HireEase verification code is: ${otp}\n\nThis code expires in 15 minutes. Enter this code to verify your candidate account.\n\nHireEase Services`;

  const result = await dispatchEmail({
    emailId,
    recipientEmail: candidateEmail,
    recipientName: candidateName,
    subject,
    htmlContent,
    textContent
  });

  console.log(`[HireEase OTP] Verification code for ${candidateEmail}: [ ${otp} ] (Provider: ${result.provider}, Delivered: ${result.delivered})`);
  return result;
}
