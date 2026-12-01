import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare';

const origin = 'https://bridge.example.com';
const jellyfin = 'https://media.example.com';
const basePath = '/jellyfin';
const user = '1'.repeat(32);
const movieLibrary = '2'.repeat(32);
const seriesLibrary = '3'.repeat(32);
const movie = '4'.repeat(32);
const series = '5'.repeat(32);
const episode = '6'.repeat(32);
const inaccessible = '7'.repeat(32);
const token = '8'.repeat(32);
const setupKey = '9'.repeat(64);
const source = 'source-1';
const calls = [];
const titles = [
  { Id: movie, Type: 'Movie', Name: 'The Fixture Film', Overview: 'A fixture description', ProviderIds: { Imdb: 'tt1234567', Tmdb: '51' }, Genres: ['Drama'], ImageTags: { Primary: 'tag' }, ProductionYear: 2025 },
  { Id: series, Type: 'Series', Name: 'Fixture Series', ProviderIds: { Imdb: 'tt7654321', Tmdb: '52' } }
];

async function fixture(request) {
  const url = new URL(request.url);
  const path = url.pathname.slice(basePath.length);
  const auth = request.headers.get('Authorization');
  assert.equal(url.origin, jellyfin);
  assert.ok(url.pathname.startsWith(basePath + '/'));
  calls.push({ path, method: request.method });
  if (path === '/Users/AuthenticateByName') {
    const body = await request.json();
    assert.match(auth, /^MediaBrowser Client="JellyBridge", Device="JellyBridge", DeviceId="jb-[a-f0-9]{32}", Version="/);
    assert.ok(!auth.includes('Token='));
    if (body.Username === 'redirect') return new Response(null, { status: 302, headers: { Location: 'https://blocked.example.org/' } });
    if (body.Username !== 'fixture' || body.Pw !== 'fixture-password') return new Response(null, { status: 401 });
    return Response.json({ AccessToken: token, User: { Id: user } });
  }
  assert.ok(auth.includes('Token="' + token + '"'));
  if (path === '/Sessions/Logout') return new Response(null, { status: 204 });
  if (path === '/UserViews') {
    assert.equal(url.searchParams.get('userId'), user);
    return Response.json({ Items: [
      { Id: movieLibrary, Name: 'Fixture Movies', CollectionType: 'movies' },
      { Id: seriesLibrary, Name: 'Fixture Shows', CollectionType: 'tvshows' },
      { Id: inaccessible, Name: 'Music only', CollectionType: 'music' }
    ] });
  }
  if (path === '/Items') {
    assert.equal(url.searchParams.get('userId'), user);
    const parent = url.searchParams.get('parentId');
    const matching = parent === movieLibrary ? titles[0] : parent === seriesLibrary ? titles[1] : null;
    const search = url.searchParams.get('searchTerm');
    const skip = Number(url.searchParams.get('startIndex'));
    return Response.json({ Items: matching && !skip && (!search || matching.Name.includes(search)) ? [matching] : [] });
  }
  if (path === `/Shows/${series}/Episodes`) {
    return Response.json({ Items: [
      { Id: episode, Name: 'Pilot', ParentIndexNumber: 1, IndexNumber: 1, IndexNumberEnd: 2, Overview: 'Series premiere' },
      { Id: inaccessible, Name: 'Missing', ParentIndexNumber: 1, IndexNumber: 3, LocationType: 'Virtual' }
    ] });
  }
  if (path.endsWith('/Ancestors')) {
    const id = path.split('/')[2];
    return Response.json([{ Id: id === movie ? movieLibrary : id === series ? seriesLibrary : inaccessible }]);
  }
  if (path.endsWith('/Images/Primary')) {
    return new Response('fixture-poster', { headers: { 'Content-Type': 'image/jpeg' } });
  }
  if ([movie, episode].some(id => path === `/Items/${id}/PlaybackInfo`)) {
    const body = await request.json();
    assert.deepEqual(body, { UserId: user, EnableDirectPlay: true, EnableDirectStream: false, EnableTranscoding: false });
    return Response.json({ MediaSources: [
      { Id: source, Container: 'mp4', SupportsDirectPlay: true, MediaStreams: [{ Type: 'Video', Codec: 'h264', Height: 1080 }, { Type: 'Audio', Codec: 'aac' }] },
      { Id: 'transcode-only', Container: 'mp4', SupportsDirectPlay: false },
      { Id: 'remote-only', Container: 'mp4', SupportsDirectPlay: true, IsRemote: true }
    ] });
  }
  if (path === `/Videos/${movie}/stream.mp4` || path === `/Videos/${episode}/stream.mp4`) {
    assert.equal(url.searchParams.get('static'), 'true');
    assert.equal(url.searchParams.get('mediaSourceId'), source);
    assert.equal(request.headers.get('Range'), 'bytes=0-3');
    return new Response(request.method === 'HEAD' ? null : 'demo', { status: 206, headers: {
      'Content-Range': 'bytes 0-3/100', 'Content-Length': '4', 'Accept-Ranges': 'bytes', 'Set-Cookie': 'upstream=private'
    } });
  }
  if (path === `/Items/${inaccessible}`) return Response.json({ Id: inaccessible, Type: 'Movie', ImageTags: { Primary: 'private' } });
  const title = titles.find(item => path === '/Items/' + item.Id);
  return title ? Response.json(title) : new Response(null, { status: 404 });
}

const runtime = new Miniflare(convertV4MiniflareOptions({
  modules: ['worker', 'security', 'jellyfin', 'addon', 'store'].map(name => ({ type: 'ESModule', path: 'src/' + name + '.js' })),
  compatibilityDate: '2026-10-01',
  durableObjects: { SESSIONS: { className: 'SessionStore', useSQLite: true } },
  bindings: {
    JELLYFIN_SERVERS: jellyfin + basePath, SETUP_KEY: setupKey, SESSION_SECRET: 'a'.repeat(64),
    MEDIA_SECRET: 'b'.repeat(64), ENABLE_VIDEO_RELAY: 'true'
  },
  outboundService: fixture,
  serviceBindings: {
    ASSETS: async request => {
      const name = new URL(request.url).pathname.slice(1) || 'index.html';
      return new Response(await readFile('public/' + name), { headers: { 'Content-Type': name.endsWith('.html') ? 'text/html' : 'text/javascript' } });
    }
  }
}));
after(() => runtime.dispose());

const get = (path, options) => runtime.dispatchFetch(new URL(path, origin).href, options);
const post = (route, body, requestOrigin = origin) => get('/api/' + route, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Origin: requestOrigin }, body: JSON.stringify(body)
});
const credentials = { setupKey, server: jellyfin + basePath + '/', username: 'fixture', password: 'fixture-password' };

async function decode(response, expected = 200) {
  const value = await response.json();
  assert.equal(response.status, expected, JSON.stringify(value));
  return value;
}

async function connect() {
  const result = await decode(await post('test', credentials));
  assert.ok(!JSON.stringify(result).includes(token));
  assert.deepEqual(result.libraries.map(library => library.id), [movieLibrary, seriesLibrary]);
  return { installation: result.installation, managementKey: result.managementKey };
}

async function install(mode, libraries = [movieLibrary, seriesLibrary]) {
  const management = await connect();
  const { manifestUrl } = await decode(await post('install', { ...management, libraries, mode, acceptDirect: true }));
  assert.equal(new URL(manifestUrl).origin, origin);
  assert.ok(!manifestUrl.includes(token) && !manifestUrl.includes(management.managementKey));
  return { management, manifestUrl, addon: manifestUrl.slice(0, -'/manifest.json'.length) };
}

test('configuration page and credential checks', async () => {
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
  const html = await page.text();
  for (const label of ['Test connection', 'Install in Stremio', 'Copy Manifest URL', 'Revoke connection']) assert.ok(html.includes(label));
  await decode(await post('test', credentials, 'https://wrong.example.com'), 403);
  await decode(await post('test', { ...credentials, setupKey: '0'.repeat(64) }), 403);
  const previous = calls.length;
  for (const server of ['https://127.0.0.1', 'https://unapproved.example.com', jellyfin + '/different', 'https://media.example.com@other.example.com']) {
    await decode(await post('test', { ...credentials, server }), 400);
  }
  assert.equal(calls.length, previous);
  await decode(await post('test', { ...credentials, password: 'incorrect' }), 401);
  await decode(await post('test', { ...credentials, username: 'redirect' }), 502);
});

test('installs manifest, reads authorized catalogs and resolves posters, search and series metadata', async () => {
  const { addon, manifestUrl, management } = await install('relay');
  const manifestResponse = await get(manifestUrl);
  assert.equal(manifestResponse.headers.get('Access-Control-Allow-Origin'), '*');
  assert.match(manifestResponse.headers.get('Cache-Control'), /no-store/);
  const manifest = await decode(manifestResponse);
  assert.equal(manifest.name, 'JellyBridge');
  assert.deepEqual(manifest.catalogs.map(catalog => catalog.type), ['movie', 'series']);
  await decode(await get(manifestUrl.replace(/\/[a-f0-9]{64}\/manifest/, '/' + '0'.repeat(64) + '/manifest')), 404);
  await decode(await post('install', { ...management, mode: 'relay', libraries: [movieLibrary] }), 404);

  const retry = await decode(await post('install', { ...management, mode: 'relay', libraries: [seriesLibrary, movieLibrary] }));
  assert.equal(retry.manifestUrl, manifestUrl);

  const movieCatalog = addon + '/catalog/movie/jf-' + movieLibrary;
  const { metas: [card] } = await decode(await get(movieCatalog + '.json'));
  assert.deepEqual([card.id, card.name, card.description, card.genres[0], card.imdb_id], ['jf:' + movie, 'The Fixture Film', 'A fixture description', 'Drama', 'tt1234567']);
  assert.equal((await get(card.poster)).headers.get('Content-Type'), 'image/jpeg');
  assert.equal((await decode(await get(movieCatalog + '/search=Fixture%20Film&skip=0.json'))).metas.length, 1);
  assert.deepEqual((await decode(await get(movieCatalog + '/search=No%20Match.json'))).metas, []);
  assert.deepEqual((await decode(await get(movieCatalog + '/skip=50.json'))).metas, []);

  const shows = await decode(await get(addon + '/catalog/series/jf-' + seriesLibrary + '.json'));
  assert.equal(shows.metas[0].id, 'jf:' + series);
  const result = await decode(await get(addon + '/meta/series/' + encodeURIComponent(shows.metas[0].id) + '.json'));
  assert.deepEqual(result.meta.videos, [{ id: 'jf:' + series + ':1:1', title: 'Pilot', season: 1, episode: 1, overview: 'Series premiere' }]);
});

test('scopes direct playback to selected libraries and matches only exact provider IDs', async () => {
  const { addon, management } = await install('direct', [movieLibrary]);
  const { streams } = await decode(await get(addon + '/stream/movie/tt1234567.json'));
  assert.equal(streams.length, 1);
  assert.equal(streams[0].url, jellyfin + basePath + '/Videos/' + movie + '/stream.mp4?static=true&mediaSourceId=' + source);
  assert.ok(streams[0].behaviorHints.proxyHeaders.request.Authorization.includes('Token="' + token + '"'));
  assert.ok(!streams[0].url.includes(token));
  for (const path of ['/stream/movie/tt1234568.json', '/stream/movie/jf:' + inaccessible + '.json',
    '/stream/series/tt7654321:1:1.json']) await decode(await get(addon + path)).then(value => assert.deepEqual(value.streams, []));
  await decode(await get(addon + '/meta/series/jf:' + series + '.json'), 404);
  await decode(await get(addon + '/poster/' + inaccessible + '.jpg'), 404);
  await decode(await post('revoke', { ...management, managementKey: '0'.repeat(64) }), 404);
});

test('relay uses bounded, revocable playback URLs and preserves byte ranges', async () => {
  const { addon, manifestUrl, management } = await install('relay');
  const movieResult = await decode(await get(addon + '/stream/movie/tmdb:51.json'));
  const showResult = await decode(await get(addon + '/stream/series/tt7654321:1:2.json'));
  assert.equal(movieResult.streams.length, 1);
  assert.equal(showResult.streams.length, 1);
  assert.ok(!JSON.stringify([movieResult, showResult]).includes(token));
  const range = { headers: { Range: 'bytes=0-3' } };
  for (const { url } of [movieResult.streams[0], showResult.streams[0]]) {
    const response = await get(url, range);
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 0-3/100');
    assert.equal(response.headers.get('Content-Length'), '4');
    assert.equal(response.headers.get('Set-Cookie'), null);
    assert.equal(await response.text(), 'demo');
    assert.equal((await get(url, { ...range, method: 'HEAD' })).status, 206);
  }
  const playback = movieResult.streams[0].url;
  await decode(await get(playback.replace(source, 'other'), range), 404);
  await decode(await get(playback, { headers: { Range: 'bytes=0-1,3-4' } }), 416);
  assert.deepEqual(await decode(await post('revoke', management)), { jellyfinSignedOut: true });
  assert.ok(calls.some(call => call.path === '/Sessions/Logout' && call.method === 'POST'));
  await decode(await get(manifestUrl), 404);
  await decode(await get(playback, range), 404);
});
