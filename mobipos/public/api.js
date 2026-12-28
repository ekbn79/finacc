// The only module that knows how the EKBN MobiFinAcc App API v1 is reached.
export class ApiError extends Error {
  constructor(status, code, message, body) { super(message || code); Object.assign(this, { status, code, body }); }
}
export class NetworkError extends Error {}

export function cleanServerUrl(text) {
  let u;
  try { u = new URL(/^[a-z]+:\/\//i.test(text.trim()) ? text.trim() : 'https://' + text.trim()); } catch { throw new Error('That address is not valid'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new Error('The address must start with https://');
  return u.origin + u.pathname.replace(/\/+$/, '');
}

export class HttpApi {
  constructor(server, token) { this.server = server; this.token = token; }
  async call(method, path, body) {
    let res, data = null;
    try {
      res = await fetch(this.server + '/api/pos/v1' + path, {
        method, signal: AbortSignal.timeout(20000), cache: 'no-store', credentials: 'omit',
        headers: { ...(body && { 'Content-Type': 'application/json' }), ...(this.token && { Authorization: 'Bearer ' + this.token }) },
        body: body && JSON.stringify(body),
      });
      const text = await res.text();
      try { data = JSON.parse(text); } catch { /* handled below */ }
    } catch (e) { throw new NetworkError('No connection to the accounting app', { cause: e }); }
    // Mobile network login pages, robot checks and hosting error pages answer in place of the accounting app,
    // with any status. Only the app's own JSON counts as an answer, so nothing is dropped because of them.
    if (!data || typeof data !== 'object' || (!res.ok && !data.error?.code)) throw new NetworkError('A web page answered instead of the accounting app. It may be a network login page or a robot check on the website.');
    if (!res.ok) throw new ApiError(res.status, data.error.code, data.error.message, { ...data, ...data.error });
    return data;
  }
  pair(code, device_name) { return this.call('POST', '/pair', { code, device_name }); }
  catalog(since) { return this.call('GET', '/catalog' + (since ? '?since=' + encodeURIComponent(since) : '')); }
  collect(req) { return this.call('POST', '/collections', req); }
  collection(id) { return this.call('GET', '/collections/' + encodeURIComponent(id)); }
  fiscal(ids) { return this.call('GET', '/fiscal?ids=' + ids.map(encodeURIComponent).join(',')); }
  events(events) { return this.call('POST', '/events', { events }); }
}
