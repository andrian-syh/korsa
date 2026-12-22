// HTTP client. One place for the CSRF token, error shape, and live events.

export class ApiError extends Error {
  constructor(status, message, data = {}) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

const OFFLINE = "Can't reach korsa. Check that `korsa ui` is still running, then try again.";
let csrfToken = '';

async function send(path, { method = 'GET', body, ifMatch } = {}) {
  const headers = {};
  if (method !== 'GET') headers['X-Korsa-Token'] = csrfToken;
  if (body) headers['Content-Type'] = 'application/json';
  if (ifMatch) headers['If-Match'] = `"${ifMatch}"`;
  let res;
  try {
    res = await fetch(path, { method, headers, body: body && JSON.stringify(body) });
  } catch {
    throw new ApiError(0, OFFLINE);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? `Request failed (${res.status})`, data);
  return data;
}

export const get = (path, params) => send(params ? `${path}?${new URLSearchParams(params)}` : path);

/** Sends a change. A restarted server issues a new token, so a refused one is renewed once. */
export async function mutate(method, path, body, options) {
  const renew = async () => { ({ csrfToken } = await get('/api/session')); };
  if (!csrfToken) await renew();
  try {
    return await send(path, { method, body, ...options });
  } catch (err) {
    if (err.status !== 403 || !/CSRF/.test(err.message)) throw err;
    await renew();
    return send(path, { method, body, ...options });
  }
}

export function subscribe(onEvent) {
  new EventSource('/api/events').onmessage = onEvent;
}
