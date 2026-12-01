import { api, episodes, items, jellyfinAuthorization, jellyfinUrl, selectedItem, upstream } from './jellyfin.js';
import { HttpError, itemId, matches, sign } from './security.js';

const types = ['movie', 'series'];
const providerId = /^(tt\d{5,12}|tmdb:[1-9]\d{0,10})$/;
export const sourceId = /^[a-z0-9_-]{1,128}$/i;
const containers = new Set(['mp4', 'm4v', 'mkv', 'webm', 'mov', 'avi', 'mpeg', 'mpg', 'ts', 'm2ts', 'wmv', 'flv', 'ogv']);
const pageSize = 50;

function catalogList(session) {
  return session.libraries.flatMap(library => library.types.map(type => ({
    type, id: 'jf-' + library.id, name: library.name,
    extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }]
  })));
}

export function manifest(session, installation) {
  return {
    id: 'org.jellybridge.' + installation.slice(0, 24), version: '0.1.0', name: 'JellyBridge',
    description: 'Movies and series from your Jellyfin libraries.',
    types, catalogs: catalogList(session),
    resources: ['catalog', { name: 'meta', types, idPrefixes: ['jf:'] },
      { name: 'stream', types, idPrefixes: ['jf:', 'tt', 'tmdb:'] }]
  };
}

function preview(item, type, base) {
  const providers = item.ProviderIds ?? {};
  const imdb = /^tt\d{5,12}$/.test(providers.Imdb) ? providers.Imdb : undefined;
  return {
    id: 'jf:' + item.Id, type, name: item.Name, description: item.Overview,
    releaseInfo: item.ProductionYear ? String(item.ProductionYear) : undefined,
    genres: item.Genres, imdb_id: imdb,
    poster: item.ImageTags?.Primary ? base + '/poster/' + item.Id + '.jpg' : undefined,
    posterShape: 'poster'
  };
}

export async function catalog(session, type, id, extra, base, fetcher) {
  const library = catalogList(session).find(entry => entry.type === type && entry.id === id);
  if (!library) return { metas: [] };
  const params = new URLSearchParams(extra);
  const rawSkip = params.get('skip') ?? '0';
  if (!/^\d{1,6}$/.test(rawSkip)) throw new HttpError(400, 'Invalid catalog offset.');
  const search = params.get('search')?.trim().slice(0, 150) || undefined;
  const results = await items(session, type, id.slice(3), { startIndex: Number(rawSkip), limit: pageSize, searchTerm: search }, fetcher);
  return { metas: results.filter(item => itemId.test(item.Id)).map(item => preview(item, type, base)) };
}

export async function meta(session, type, id, base, fetcher) {
  const item = id.startsWith('jf:') ? await selectedItem(session, id.slice(3), type, fetcher) : null;
  if (!item) throw new HttpError(404, 'Jellyfin title not found.');
  const result = preview(item, type, base);
  if (type === 'series') {
    const videos = await episodes(session, item.Id, fetcher);
    result.videos = videos.map(episode => ({
      id: result.id + ':' + episode.ParentIndexNumber + ':' + episode.IndexNumber,
      title: episode.Name, season: episode.ParentIndexNumber, episode: episode.IndexNumber,
      overview: episode.Overview, released: episode.PremiereDate
    }));
  }
  return { meta: result };
}

function videoId(type, id) {
  const input = /^(jf:[a-f0-9]{32}|tt\d{5,12}|tmdb:[1-9]\d{0,10})(?::(\d{1,5}):(\d{1,5}))?$/i.exec(id);
  if (!input || (type === 'series') !== (input[2] !== undefined)) return null;
  return { title: input[1], season: Number(input[2]), episode: Number(input[3]) };
}

async function matchExternal(session, type, id, fetcher) {
  if (!providerId.test(id)) return null;
  const imdb = id.startsWith('tt');
  const expected = imdb ? id : id.slice(5);
  const libraries = session.libraries.filter(library => library.types.includes(type));
  const offsets = libraries.map(() => 0);
  // Jellyfin exposes presence filters but no public equality filter on provider IDs.
  // Stay within the Worker subrequest budget and give each selected library a turn.
  for (let request = 0; request < 24 && libraries.length; request++) {
    const library = libraries.shift();
    const offset = offsets.shift();
    const results = await items(session, type, library.id, {
      fields: 'ProviderIds', enableImages: false, enableTotalRecordCount: false,
      [imdb ? 'hasImdbId' : 'hasTmdbId']: true, startIndex: offset, limit: 100
    }, fetcher);
    const match = results.find(item => itemId.test(item.Id) && item.ProviderIds?.[imdb ? 'Imdb' : 'Tmdb'] === expected);
    if (match) return match;
    if (results.length === 100) {
      libraries.push(library);
      offsets.push(offset + 100);
    }
  }
  return null;
}

export function videoPath(id, container) {
  return `Videos/${id}/stream.${container}`;
}

export function videoParams(source) {
  return { static: true, mediaSourceId: source };
}

export async function streams(session, type, id, origin, installation, env, fetcher) {
  const parsed = videoId(type, id);
  if (!parsed) return { streams: [] };
  const { title, season, episode } = parsed;
  const item = title.startsWith('jf:') ? await selectedItem(session, title.slice(3), type, fetcher)
    : await matchExternal(session, type, title, fetcher);
  if (!item) return { streams: [] };
  const videos = type === 'movie' ? [item] : (await episodes(session, item.Id, fetcher, season, episode)).slice(0, 5);
  const output = [];
  for (const video of videos) {
    const { MediaSources = [] } = await api(session, `Items/${video.Id}/PlaybackInfo`, {
      method: 'POST', fetcher, params: { userId: session.user, enableDirectPlay: true, enableDirectStream: false, enableTranscoding: false },
      body: { UserId: session.user, EnableDirectPlay: true, EnableDirectStream: false, EnableTranscoding: false }
    });
    for (const source of MediaSources.slice(0, 8)) {
      const container = source.Container?.toLowerCase();
      if (!source.SupportsDirectPlay || source.IsRemote || source.RequiresOpening || !containers.has(container) || !sourceId.test(source.Id ?? '')) continue;
      const videoTrack = source.MediaStreams?.find(track => track.Type === 'Video');
      const audio = source.MediaStreams?.find(track => track.Type === 'Audio');
      const description = [videoTrack?.Height && videoTrack.Height + 'p', videoTrack?.Codec, audio?.Codec, container].filter(Boolean).join(' · ');
      if (session.mode === 'direct') {
        output.push({
          name: 'JellyBridge · Direct', description,
          url: jellyfinUrl(session, videoPath(video.Id, container), videoParams(source.Id)),
          behaviorHints: { notWebReady: true, proxyHeaders: { request: { Authorization: jellyfinAuthorization(session) } } }
        });
      } else if (env.ENABLE_VIDEO_RELAY === 'true') {
        const expires = Math.floor(Date.now() / 1000) + 8 * 3600;
        const path = `/${installation}/${video.Id}/${source.Id}/${expires}/video.${container}`;
        const signature = await sign(env.MEDIA_SECRET, path);
        output.push({ name: 'JellyBridge · Relay', description, url: origin + '/play/' + signature + path,
          ...(container !== 'mp4' && { behaviorHints: { notWebReady: true } }) });
      }
    }
  }
  return { streams: output };
}

export async function verifyMedia(url, secret) {
  const match = /^\/play\/([a-f0-9]{64})(\/([a-f0-9]{64})\/([a-f0-9]{32})\/([a-z0-9_-]{1,128})\/(\d{1,12})\/video\.([a-z0-9]+))$/i.exec(url.pathname);
  if (!match) return null;
  const [, signature, path, installation, video, source, expires, container] = match;
  if (Number(expires) <= Date.now() / 1000 || !containers.has(container) || !matches(signature, await sign(secret, path))) return null;
  return { installation, video, source, container };
}

export async function relay(session, media, request, fetcher) {
  const range = request.headers.get('Range');
  if (range && !/^bytes=(?:\d{1,18}-\d{0,18}|-\d{1,18})$/.test(range)) throw new HttpError(416, 'Unsupported byte range.');
  const response = await upstream(session, videoPath(media.video, media.container), {
    method: request.method, params: videoParams(media.source), headers: range ? { Range: range } : {}, timeout: false, fetcher
  });
  if (![200, 206, 416].includes(response.status)) {
    await response.body?.cancel();
    throw new HttpError([401, 403, 404].includes(response.status) ? response.status : 502, 'Jellyfin could not serve this video.');
  }
  const headers = new Headers({ 'Cache-Control': 'private, no-store', 'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges', 'X-Content-Type-Options': 'nosniff',
    'Content-Type': media.container === 'mp4' ? 'video/mp4' : 'application/octet-stream' });
  for (const name of ['Content-Length', 'Content-Range', 'Accept-Ranges']) {
    const value = response.headers.get(name);
    if (value) headers.set(name, value);
  }
  return new Response(response.body, { status: response.status, headers });
}
