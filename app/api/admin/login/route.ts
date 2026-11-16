import { NextRequest, NextResponse } from 'next/server';
import { createAdminSessionToken, getAdminCookieName, getAdminCookieMaxAge, getAdminPassword } from '@/lib/server/admin-auth';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const rawPassword = typeof body?.password === 'string' ? body.password : '';
    const password = rawPassword.trim();

    const expectedPassword = getAdminPassword();
    if (!expectedPassword) {
      console.error('[admin-login] ADMIN_KEY is not configured on the server (environment variable missing or empty).');
      return NextResponse.json({ ok: false }, { status: 401 });
    }
    if (password !== expectedPassword) {
      return NextResponse.json({ ok: false }, { status: 401 });
    }

    const token = createAdminSessionToken();
    const res = NextResponse.json({ ok: true });
    const isProd = process.env.NODE_ENV === 'production';
    res.cookies.set(getAdminCookieName(), token, {
      httpOnly: true,
      secure: isProd,
      sameSite: 'lax',
      path: '/',
      maxAge: getAdminCookieMaxAge(),
    });
    return res;
  } catch (error) {
    console.error('[admin-login] login failed after password check:', error);
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
