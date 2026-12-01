const encoder = new TextEncoder();
export const capability = /^[a-f0-9]{64}$/;
export const itemId = /^[a-f0-9]{32}$/i;
export const randomKey = () => hex(crypto.getRandomValues(new Uint8Array(32)));
export const hex = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function matches(first, second) {
  if (typeof first !== 'string' || typeof second !== 'string' || first.length !== second.length) return false;
  let difference = 0;
  for (let index = 0; index < first.length; index++) difference |= first.charCodeAt(index) ^ second.charCodeAt(index);
  return difference === 0;
}

function normalizeServer(input) {
  if (typeof input !== 'string' || !/^https:\/\/[a-z0-9.-]+(?::443)?(?:\/[a-z0-9._~/-]*)?$/i.test(input)) return null;
  const url = new URL(input);
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i.test(url.hostname)) return null;
  if (/(?:^|\.)(?:localhost|local|internal|test|invalid|onion|home\.arpa)$/i.test(url.hostname)) return null;
  return url.origin + url.pathname.replace(/\/+$/, '');
}

export function allowedServer(input, env) {
  const normalize = value => {
    try { return normalizeServer(value.trim()); } catch { return null; }
  };
  const server = normalize(input);
  if (!server || !String(env.JELLYFIN_SERVERS ?? '').split(',').map(normalize).includes(server)) {
    throw new HttpError(400, 'Use an HTTPS Jellyfin server approved by this deployment.');
  }
  return server;
}

async function key(secret, algorithm, usages) {
  if (!capability.test(secret ?? '')) throw new HttpError(503, 'JellyBridge requires deployment secrets.');
  const bytes = Uint8Array.from(secret.match(/../g), byte => parseInt(byte, 16));
  return crypto.subtle.importKey('raw', bytes, algorithm, false, usages);
}

export async function seal(secret, id, data) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(id) },
    await key(secret, 'AES-GCM', ['encrypt']), encoder.encode(JSON.stringify(data)));
  return { iv, ciphertext };
}

export async function unseal(secret, id, { iv, ciphertext }) {
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(id) },
    await key(secret, 'AES-GCM', ['decrypt']), ciphertext);
  return JSON.parse(new TextDecoder().decode(plaintext));
}

export async function sign(secret, value) {
  const hmac = await key(secret, { name: 'HMAC', hash: 'SHA-256' }, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', hmac, encoder.encode(value)));
}
