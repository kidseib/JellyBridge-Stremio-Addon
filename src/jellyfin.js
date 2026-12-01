import { HttpError, itemId } from './security.js';

const fields = 'Overview,Genres,ProviderIds';
export const jellyfinType = { movie: 'Movie', series: 'Series' };

export function jellyfinAuthorization(session) {
  const token = session.token ? `, Token="${session.token}"` : '';
  return `MediaBrowser Client="JellyBridge", Device="JellyBridge", DeviceId="${session.device}", Version="0.1.0"${token}`;
}

export function jellyfinUrl(session, path, params = {}) {
  const url = new URL(session.server + '/' + path);
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(name, value);
  }
  return url.href;
}

export async function upstream(session, path, options = {}) {
  const { params, body, method = 'GET', headers = {}, timeout = true, fetcher = fetch } = options;
  try {
    return await fetcher(jellyfinUrl(session, path, params), {
      method, redirect: 'manual', cache: 'no-store',
      headers: { ...headers, Authorization: jellyfinAuthorization(session), ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body), ...(timeout && { signal: AbortSignal.timeout(12000) })
    });
  } catch {
    throw new HttpError(502, 'The Jellyfin server could not be reached.');
  }
}

export async function api(session, path, options) {
  const response = await upstream(session, path, options);
  if (!response.ok) {
    await response.body?.cancel();
    if ([401, 403, 404].includes(response.status)) throw new HttpError(response.status, 'Jellyfin denied access or the item is unavailable.');
    throw new HttpError(502, 'Jellyfin returned an unexpected response.');
  }
  if (response.status === 204) return null;
  try { return await response.json(); }
  catch { throw new HttpError(502, 'Jellyfin returned an invalid API response.'); }
}

export async function authorizedLibraries(session, fetcher) {
  const { Items = [] } = await api(session, 'UserViews', { params: { userId: session.user, includeExternalContent: false }, fetcher });
  const supported = { movies: ['movie'], tvshows: ['series'], mixed: ['movie', 'series'], '': ['movie', 'series'] };
  return Items.filter(library => itemId.test(library.Id) && Object.hasOwn(supported, library.CollectionType ?? '')).slice(0, 40)
    .map(library => ({ id: library.Id, name: library.Name, types: supported[library.CollectionType ?? ''] }));
}

export async function items(session, type, library, extra, fetcher) {
  const response = await api(session, 'Items', { fetcher, params: {
    userId: session.user, parentId: library, recursive: true, includeItemTypes: jellyfinType[type],
    fields, sortBy: 'SortName', enableUserData: false, isMissing: false, ...extra
  } });
  return response.Items ?? [];
}

export async function selectedItem(session, id, type, fetcher) {
  if (!itemId.test(id)) return null;
  try {
    const params = { userId: session.user };
    const options = { fetcher, params };
    const item = await api(session, `Items/${id}`, options);
    if (item.Type !== jellyfinType[type] || item.IsPlaceHolder) return null;
    const ancestors = await api(session, `Items/${id}/Ancestors`, options);
    return ancestors.some(ancestor => session.libraries.some(library => library.id === ancestor.Id && library.types.includes(type))) ? item : null;
  } catch (error) {
    if ([403, 404].includes(error.status)) return null;
    throw error;
  }
}

export async function episodes(session, series, fetcher, season, episode) {
  const { Items = [] } = await api(session, `Shows/${series}/Episodes`, {
    fetcher, params: { userId: session.user, fields: 'Overview', isMissing: false, enableUserData: false }
  });
  return Items.filter(item => itemId.test(item.Id) && !item.IsPlaceHolder && item.LocationType !== 'Virtual' &&
    Number.isInteger(item.ParentIndexNumber) && item.ParentIndexNumber >= 0 &&
    Number.isInteger(item.IndexNumber) && item.IndexNumber > 0 &&
    (season === undefined || (item.ParentIndexNumber === season &&
      episode >= item.IndexNumber && episode <= (item.IndexNumberEnd ?? item.IndexNumber))))
    .sort((a, b) => a.ParentIndexNumber - b.ParentIndexNumber || a.IndexNumber - b.IndexNumber);
}

export async function logout(session, fetcher) {
  try {
    const response = await upstream(session, 'Sessions/Logout', { method: 'POST', fetcher });
    await response.body?.cancel();
    return response.ok || response.status === 401;
  } catch {
    return false;
  }
}
