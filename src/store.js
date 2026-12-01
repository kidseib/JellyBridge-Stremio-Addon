import { allowedServer, matches, seal, unseal } from './security.js';
import { logout } from './jellyfin.js';

export class SessionStore {
  constructor(state, env) {
    this.storage = state.storage;
    this.env = env;
  }

  async fetch(request) {
    const { action, id, key, data } = await request.json();
    return this.storage.transaction(async transaction => {
      if (action === 'create') {
        await transaction.setAlarm(data.expires);
        await transaction.put('session', await seal(this.env.SESSION_SECRET, id, data));
        await transaction.put('id', id);
        return Response.json(true);
      }

      const record = await transaction.get('session');
      if (!record) return Response.json(null);
      const session = await unseal(this.env.SESSION_SECRET, id, record);
      if (session.expires <= Date.now()) return Response.json(null);
      const manage = matches(key, session.manage);
      if (action === 'read' && session.active && matches(key, session.reader)) return Response.json(session);
      if (action === 'media' && session.active) return Response.json(session);
      if (action === 'revoke' && manage) {
        await transaction.delete(['session', 'id']);
        await transaction.deleteAlarm();
        return Response.json(session);
      }
      if (action !== 'activate' || !manage) return Response.json(null);
      const selected = session.libraries.filter(library => data.libraries.includes(library.id));
      if (selected.length !== data.libraries.length) return Response.json(null);
      if (session.active) {
        if (data.mode !== session.mode || selected.length !== session.libraries.length) return Response.json(null);
      } else {
        session.active = true;
        session.libraries = selected;
        session.mode = data.mode;
        session.expires = Date.now() + 90 * 86400_000;
        await transaction.setAlarm(session.expires);
        await transaction.put('session', await seal(this.env.SESSION_SECRET, id, session));
      }
      return Response.json({ reader: session.reader, expires: session.expires });
    });
  }

  async alarm() {
    const session = await this.storage.transaction(async transaction => {
      const id = await transaction.get('id');
      const record = await transaction.get('session');
      if (!id || !record) return null;
      const session = await unseal(this.env.SESSION_SECRET, id, record);
      if (session.expires > Date.now()) {
        await transaction.setAlarm(session.expires);
        return null;
      }
      await transaction.delete(['session', 'id']);
      return session;
    });
    if (session) {
      try { allowedServer(session.server, this.env); } catch { return; }
      await logout(session);
    }
  }
}

export async function store(env, id, action, key, data) {
  const stub = env.SESSIONS.getByName(id);
  const response = await stub.fetch('https://session.invalid/', {
    method: 'POST', body: JSON.stringify({ id, action, key, data })
  });
  return response.json();
}
