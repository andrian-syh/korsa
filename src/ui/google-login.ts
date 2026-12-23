import { loginWithLoopbackPkce, type OAuthFetchLike } from '../sync/gdrive-oauth.js';

export interface GoogleLoginState {
  state: 'idle' | 'waiting' | 'failed';
  /** Page of Google that the user has to open. It holds no secret. */
  url?: string;
  error?: string;
}

/** Runs one Google sign-in at a time for the dashboard. The tokens go straight to the settings folder. */
export function createGoogleLogin(homeDir: string, onChange: () => void, fetchImpl?: OAuthFetchLike) {
  let current: GoogleLoginState = { state: 'idle' };
  let attempt = 0;
  return {
    status: () => current,
    start(client: { clientId: string; clientSecret?: string; scope: string }): Promise<string> {
      const id = ++attempt;
      // An older attempt that ends late must not overwrite the newer one.
      const settle = (next: GoogleLoginState) => {
        if (id !== attempt) return;
        current = next;
        onChange();
      };
      return new Promise((resolve, reject) => {
        loginWithLoopbackPkce({
          ...client,
          homeDir,
          fetchImpl,
          onAuthorizeUrl: (url) => {
            settle({ state: 'waiting', url });
            resolve(url);
          },
        }).then(
          () => settle({ state: 'idle' }),
          (err: Error) => {
            settle({ state: 'failed', error: err.message });
            reject(err);
          },
        );
      });
    },
  };
}
