import type { RunningUiServer } from '../../src/ui/server.js';

/** Uses the one-time link as a browser does, and returns a fetch that sends the cookie it got. */
export async function signIn(ui: RunningUiServer): Promise<typeof fetch> {
  const res = await fetch(ui.loginUrl);
  const cookie = res.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error(`Sign-in failed with ${res.status}`);
  return (input, init) => fetch(input, { ...init, headers: { ...(init?.headers as Record<string, string>), cookie } });
}
