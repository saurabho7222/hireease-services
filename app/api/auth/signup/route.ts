import { db, body, fail, ApiError } from '@/lib/server';
import {
  ensureAuthTables,
  hashPassword,
  generateSalt,
  createAndSendEmailOtp,
  createSession
} from '@/lib/auth-server';
import { isLiveEmailConfigured } from '@/lib/email-service';
import { z } from 'zod';

const signupSchema = z.object({
  name: z.string().trim().min(2, 'Enter your full name (at least 2 characters).').max(100),
  email: z.string().trim().email('Enter a valid email address.').toLowerCase(),
  password: z.string().min(6, 'Password must be at least 6 characters.').max(100)
});

export async function POST(r: Request) {
  try {
    await ensureAuthTables();
    const data = signupSchema.parse(await body(r));
    const d = db();
    const now = new Date().toISOString();

    // Check if user already exists
    const existing = await d.prepare('SELECT id, email_verified, role FROM users WHERE email = ?').bind(data.email).first<{
      id: string;
      email_verified: number;
      role: string;
    }>();

    if (existing) {
      throw new ApiError('An account with this email address already exists. Please sign in or use password recovery.', 409);
    }

    const salt = generateSalt();
    const passwordHash = await hashPassword(data.password, salt);
    const liveEmail = isLiveEmailConfigured();

    // New candidate account - always strictly assigned role 'candidate'
    const userId = 'usr_cand_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    await d.prepare(`
      INSERT INTO users (id, email, password_hash, salt, name, role, provider, email_verified, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'candidate', 'credentials', ?, ?, ?)
    `).bind(userId, data.email, passwordHash, salt, data.name, liveEmail ? 0 : 1, now, now).run();

    // If no live email provider is configured, auto-verify and sign in immediately
    // so candidates are never blocked waiting for an OTP email that cannot be delivered.
    if (!liveEmail) {
      await d.prepare(`
        INSERT INTO profiles (user_id, email, name, address, city, country, education, institution, graduation_year, skills, experience, consented_at, updated_at)
        VALUES (?, ?, ?, '', '', '', '', '', '', '[]', '', ?, ?)
        ON CONFLICT(user_id) DO NOTHING
      `).bind(userId, data.email, data.name, now, now).run();

      const { cookie } = await createSession(userId, 'candidate');

      return new Response(JSON.stringify({
        success: true,
        requireOtp: false,
        user: {
          id: userId,
          email: data.email,
          name: data.name,
          role: 'candidate'
        },
        redirectUrl: '/dashboard'
      }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Set-Cookie': cookie,
          'Cache-Control': 'no-store'
        }
      });
    }

    // Generate and send 6-digit OTP verification email via configured live provider
    const otpResult = await createAndSendEmailOtp(data.email, data.name, true);
    if (!otpResult.delivered) {
      await d.prepare('DELETE FROM users WHERE id = ?').bind(userId).run().catch(() => {});
      throw new ApiError(
        otpResult.error
          ? `Could not send verification email: ${otpResult.error}`
          : 'Could not send verification email. Please check your email provider configuration.',
        502
      );
    }

    return new Response(JSON.stringify({
      success: true,
      requireOtp: true,
      email: data.email,
      name: data.name,
      message: 'A 6-digit verification code has been sent to your email.'
    }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store'
      }
    });
  } catch (e) {
    return fail(e);
  }
}
