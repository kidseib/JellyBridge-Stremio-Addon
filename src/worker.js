import { allowedServer, capability, HttpError, itemId, matches, randomKey } from './security.js';
import { api, authorizedLibraries, logout, selectedItem, upstream } from './jellyfin.js';
import { catalog, manifest, meta, relay, streams, verifyMedia } from './addon.js';
import { store } from './store.js';
export { SessionStore } from './store.js';

const privateHeaders = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, Content-Type' };
const json = (data, status = 200, publicApi = false) =>
  Response.json(data, { status, headers: { ...privateHeaders, ...(publicApi && cors) } });

async function readBody(request) {
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json') || !request.body) {
    throw new HttpError(415, 'Submit JSON.');
  }
  const reader = request.body.getReader();
  const bytes = new Uint8Array(8192);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.length > bytes.length) {
        await reader.cancel();
        throw new HttpError(413, 'Request is too large.');
      }
      bytes.set(value, length);
      length += value.length;
    }
    const result = JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error();
    return result;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'Invalid JSON.');
  }
}

async function testConnection(data, env, fetcher) {
  if (!capability.test(env.SETUP_KEY ?? '') || !capability.test(env.SESSION_SECRET ?? '')) {
    throw new HttpError(503, 'JellyBridge requires deployment secrets.');
  }
  if (!matches(data.setupKey, env.SETUP_KEY)) throw new HttpError(403, 'Invalid deployment setup key.');
  const server = allowedServer(data.server, env);
  if (typeof data.username !== 'string' || !data.username.trim() || data.username.length > 256 ||
      typeof data.password !== 'string' || data.password.length > 1024) {
    throw new HttpError(400, 'Enter your Jellyfin username and password.');
  }

  const id = randomKey();
  const session = { server, device: 'jb-' + id.slice(0, 32) };
  const auth = await api(session, 'Users/AuthenticateByName', {
    method: 'POST', body: { Username: data.username.trim(), Pw: data.password }, fetcher
  });
  if (!itemId.test(auth?.User?.Id) || typeof auth.AccessToken !== 'string' || !/^[a-z0-9_-]{16,128}$/i.test(auth.AccessToken)) {
    throw new HttpError(502, 'Jellyfin did not return a supported user session.');
  }
  session.user = auth.User.Id;
  session.token = auth.AccessToken;
  try {
    session.libraries = await authorizedLibraries(session, fetcher);
    if (!session.libraries.length) throw new HttpError(400, 'This account has no supported movie or series libraries.');
    session.manage = randomKey();
    session.reader = randomKey();
    session.expires = Date.now() + 15 * 60_000;
    session.active = false;
    await store(env, id, 'create', undefined, session);
  } catch (error) {
    await logout(session, fetcher);
    throw error;
  }
  return json({ installation: id, managementKey: session.manage, libraries: session.libraries,
    relay: env.ENABLE_VIDEO_RELAY === 'true' && capability.test(env.MEDIA_SECRET ?? '') });
}

async function settings(request, env, url, fetcher) {
  if (request.method !== 'POST' || request.headers.get('Origin') !== url.origin) {
    throw new HttpError(403, 'Use the JellyBridge configuration page.');
  }
  const data = await readBody(request);
  if (url.pathname === '/api/test') return testConnection(data, env, fetcher);
  if (typeof data.installation !== 'string' || typeof data.managementKey !== 'string' ||
      !capability.test(data.installation) || !capability.test(data.managementKey)) {
    throw new HttpError(400, 'Enter a valid installation ID and management key.');
  }
  if (url.pathname === '/api/revoke') {
    const session = await store(env, data.installation, 'revoke', data.managementKey);
    if (!session) throw new HttpError(404, 'Installation is unavailable or the management key is incorrect.');
    let jellyfinSignedOut = false;
    try {
      allowedServer(session.server, env);
      jellyfinSignedOut = await logout(session, fetcher);
    } catch {}
    return json({ jellyfinSignedOut });
  }
  if (url.pathname !== '/api/install') throw new HttpError(404, 'Route not found.');
  if (!Array.isArray(data.libraries) || !data.libraries.length || data.libraries.length > 40 ||
      data.libraries.some(id => typeof id !== 'string' || !itemId.test(id))) {
    throw new HttpError(400, 'Select at least one of your libraries.');
  }
  if (!(data.mode === 'direct' && data.acceptDirect === true) &&
      !(data.mode === 'relay' && env.ENABLE_VIDEO_RELAY === 'true' && capability.test(env.MEDIA_SECRET ?? ''))) {
    throw new HttpError(400, 'Choose an available playback mode.');
  }
  const result = await store(env, data.installation, 'activate', data.managementKey, { libraries: [...new Set(data.libraries)], mode: data.mode });
  if (!result) throw new HttpError(404, 'Setup is unavailable for these libraries. Test the connection again.');
  return json({ manifestUrl: url.origin + '/a/' + data.installation + '/' + result.reader + '/manifest.json', expires: result.expires });
}

async function poster(session, id, fetcher) {
  const item = await selectedItem(session, id, 'movie', fetcher) ?? await selectedItem(session, id, 'series', fetcher);
  if (!item?.ImageTags?.Primary) throw new HttpError(404, 'Poster unavailable.');
  const response = await upstream(session, 'Items/' + id + '/Images/Primary', { fetcher, params: { maxWidth: 480, quality: 85 } });
  const contentType = response.headers.get('Content-Type')?.split(';')[0];
  if (!response.ok || !['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'].includes(contentType)) {
    await response.body?.cancel();
    throw new HttpError(404, 'Poster unavailable.');
  }
  return new Response(response.body, { headers: { ...privateHeaders, ...cors, 'Content-Type': contentType } });
}

async function addon(request, env, url, fetcher) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
  const [installation, key, ...route] = url.pathname.split('/').slice(2);
  if (!capability.test(installation ?? '') || !capability.test(key ?? '')) throw new HttpError(404, 'Installation unavailable.');
  const session = await store(env, installation, 'read', key);
  if (!session) throw new HttpError(404, 'Installation unavailable.');
  allowedServer(session.server, env);
  const base = url.origin + '/a/' + installation + '/' + key;
  if (route.length === 1 && route[0] === 'manifest.json') return json(manifest(session, installation), 200, true);
  if (route.length === 2 && route[0] === 'poster' && /^[a-f0-9]{32}\.jpg$/i.test(route[1])) {
    return poster(session, route[1].slice(0, -4), fetcher);
  }
  const [resource, type, ...parts] = route;
  if (!['movie', 'series'].includes(type) || !parts.at(-1)?.endsWith('.json')) throw new HttpError(404, 'Route not found.');
  parts[parts.length - 1] = parts.at(-1).slice(0, -5);
  let id;
  try { id = decodeURIComponent(parts[0]); } catch { throw new HttpError(400, 'Invalid resource ID.'); }
  if (resource === 'catalog' && parts.length <= 2) {
    return json(await catalog(session, type, id, parts[1] ?? url.search.slice(1), base, fetcher), 200, true);
  }
  if (parts.length === 1 && resource === 'meta') return json(await meta(session, type, id, base, fetcher), 200, true);
  if (parts.length === 1 && resource === 'stream') {
    return json(await streams(session, type, id, url.origin, installation, env, fetcher), 200, true);
  }
  throw new HttpError(404, 'Route not found.');
}

export async function handle(request, env, fetcher = fetch) {
  const url = new URL(request.url);
  const publicApi = /^\/(a|play)\//.test(url.pathname);
  try {
    if (url.pathname.startsWith('/a/')) return await addon(request, env, url, fetcher);
    if (url.pathname.startsWith('/play/') && env.ENABLE_VIDEO_RELAY === 'true') {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
      if (!['GET', 'HEAD'].includes(request.method)) throw new HttpError(405, 'Method not allowed.');
      const media = await verifyMedia(url, env.MEDIA_SECRET);
      const session = media && await store(env, media.installation, 'media');
      if (session?.mode !== 'relay') throw new HttpError(404, 'Playback link unavailable.');
      allowedServer(session.server, env);
      return await relay(session, media, request, fetcher);
    }
    if (url.pathname.startsWith('/api/')) return await settings(request, env, url, fetcher);
    if (['/', '/app.js', '/style.css'].includes(url.pathname)) {
      const response = await env.ASSETS.fetch(request);
      const headers = new Headers(response.headers);
      for (const [name, value] of Object.entries(privateHeaders)) headers.set(name, value);
      headers.set('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
      return new Response(response.body, { status: response.status, headers });
    }
    return json({ error: 'Route not found.' }, 404, publicApi);
  } catch (error) {
    return json({ error: error instanceof HttpError ? error.message : 'JellyBridge could not complete the request.' },
      error instanceof HttpError ? error.status : 500, publicApi);
  }
}

export default { fetch: (request, env) => handle(request, env) };
