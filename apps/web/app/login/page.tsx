import { cookies } from 'next/headers';
import { LoginForm } from './login-form';

export default async function LoginPage() {
  const cookieStore = await cookies();
  const hasSessionCookie = Boolean(cookieStore.get('sid')?.value);
  return <LoginForm hasSessionCookie={hasSessionCookie} />;
}
