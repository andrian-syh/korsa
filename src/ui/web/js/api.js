// HTTP client. One place for the CSRF token, error shape, and live events.

export class ApiError extends Error {
  constructor(status, code, message, data = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

let csrfToken = '';

async function request(path, { method = 'GET', body, ifMatch } = {}) {
  const headers = {};
  if (method !== 'GET') headers['X-Korsa-Token'] = csrfToken;
  if (body) headers['Content-Type'] = 'application/json';
  if (ifMatch) headers['If-Match'] = `"${ifMatch}"`;
  let res;
  try {
    res = await fetch(path, { method, headers, body: body && JSON.stringify(body) });
  } catch {
    throw new ApiError(0, 'offline', 'offline');
  }
  if (res.ok) return res;
  const data = await res.json().catch(() => ({}));
  throw new ApiError(res.status, data.code ?? 'http', data.error ?? String(res.status), data);
}

const send = async (path, options) => (await request(path, options)).json();

export const get = (path, params) => send(params ? `${path}?${new URLSearchParams(params)}` : path);

/** Saves a file from the server and returns its name. Fetched first, so a failure is a message and not a broken file. */
export async function download(path, params) {
  const res = await request(`${path}?${new URLSearchParams(params)}`);
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'korsa';
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
  return name;
}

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

/** Listens only while the tab is visible, because a browser opens at most six connections to one address over all tabs. */
export function subscribe(onEvent) {
  let source;
  const follow = () => {
    source?.close();
    if (document.hidden) return;
    source = new EventSource('/api/events');
    source.onmessage = onEvent;
  };
  document.addEventListener('visibilitychange', follow);
  follow();
}
