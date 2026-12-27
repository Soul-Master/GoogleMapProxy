// Public, credential-free endpoint. Limit bursts per IP within this Worker isolate.
const windows = new Map();
function retryAfter(ip) {
  if (!ip) return 0;
  const now = Date.now();
  const current = windows.get(ip);
  if (!current || current.until <= now) {
    windows.delete(ip);
    if (windows.size >= 4096) windows.delete(windows.keys().next().value);
    windows.set(ip, { count: 1, until: now + 60000 });
    return 0;
  }
  if (current.count >= 10) return Math.ceil((current.until - now) / 1000);
  current.count++;
  return 0;
}

const validId = /^[A-Za-z0-9_-]{10,80}$/;
const maxBytes = 3 * 1024 * 1024;

function validPlace(p) {
  return typeof p?.name === 'string' && p.name.trim().length > 0 &&
    p.name.length <= 200 && !/[<>\x00-\x1f]/.test(p.name) &&
    Number.isFinite(p.lat) && Math.abs(p.lat) <= 90 &&
    Number.isFinite(p.lon) && Math.abs(p.lon) <= 180 &&
    (p.lat !== 0 || p.lon !== 0);
}

function checkGoogle(response) {
  const redirect = response.headers.get('Location') || '';
  if (response.status === 429 || response.status === 403 ||
      /^https:\/\/www\.google\.com\/sorry\//.test(redirect)) {
    throw new Error('google_challenge');
  }
  if (response.status >= 500) throw new Error('google_unavailable');
}

async function resolveListId(code, signal) {
  if (code.length !== 17) return code;
  const response = await fetch('https://maps.app.goo.gl/' + code, {
    redirect: 'manual',
    signal,
  });
  await response.body?.cancel();
  checkGoogle(response);
  const location = response.headers.get('Location');
  if (!location || response.status < 300 || response.status >= 400) return null;

  // Extract only a list ID. Never request the redirect target itself.
  const target = new URL(location);
  if (target.origin !== 'https://www.google.com' || target.username || target.password) return null;
  const list = target.pathname.match(/^\/maps\/placelists\/list\/([A-Za-z0-9_-]{10,80})\/?$/);
  if (list) return list[1];
  return target.pathname.match(/^\/maps\/.*!11m1!2s([A-Za-z0-9_-]{10,80})(?:!|$)/)?.[1] || null;
}

async function readList(response) {
  checkGoogle(response);
  if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('Google Maps list unavailable');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error('Response too large');
    }
    text += decoder.decode(value, { stream: true });
  }
  const payload = (text + decoder.decode()).replace(/^\)\]\}'\s*/, '');
  return JSON.parse(payload)[0];
}

async function fetchList(id, signal) {

  // Public shared-list service used by Maps. Its response format is undocumented.
  const endpoint = 'https://www.google.com/maps/preview/entitylist/getlist?hl=th&gl=th&pb=!1m1!1s'
    + id + '!2e2!3e2!4i500!16b1';
  const response = await fetch(endpoint, {
    redirect: 'manual',
    signal,
    cf: { cacheTtl: 0 },
  });
  const list = await readList(response);
  if (list?.[0]?.[0] !== id || !Array.isArray(list[8])) throw new Error('Unexpected list');
  const places = new Map();
  for (const row of list[8]) {
    const coords = row?.[1]?.[5];
    const place = { name: row?.[2] || row?.[1]?.[2], lat: coords?.[2], lon: coords?.[3] };
    if (!validPlace(place)) continue;
    const key = place.lat.toFixed(7) + ',' + place.lon.toFixed(7);
    if (!places.has(key)) places.set(key, place);
  }
  if (list[8].length && !places.size) throw new Error('Missing coordinates');
  return {
    source: 'live',
    fetchedAt: Date.now(),
    list: typeof list[4] === 'string' && list[4].trim() ? list[4] : 'Google Maps',
    places: [...places.values()],
    total: list[12] ?? list[8].length,
  };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Access-Control-Allow-Origin': '*',
    };
    const reply = (status, data) => new Response(data ? JSON.stringify(data) : null, { status, headers });
    if (url.pathname !== '/list') return reply(404, { error: 'path' });
    if (request.method === 'OPTIONS') {
      headers['Access-Control-Allow-Methods'] = 'GET';
      headers['Access-Control-Allow-Headers'] = 'Authorization';
      return reply(204);
    }
    if (request.method !== 'GET' || request.body) return reply(405, { error: 'GET only' });
    const id = url.searchParams.get('listId');
    if (!id || !validId.test(id) || url.search !== '?listId=' + id) {
      return reply(400, { error: 'listId only' });
    }
    const delay = retryAfter(request.headers.get('CF-Connecting-IP'));
    if (delay) {
      headers['Retry-After'] = String(delay);
      return reply(429, { error: 'Rate limit exceeded' });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    let cached;
    try {
      const fullId = await resolveListId(id, controller.signal);
      if (!fullId || !validId.test(fullId)) return reply(400, { error: 'Expected a shared Google Maps list' });

      // Short links for the same list share a cache entry in this Cloudflare location.
      const key = new Request(url.origin + '/cache/v1/' + fullId);
      const cache = globalThis.caches?.default;
      if (cache) {
        const hit = await cache.match(key).catch(() => null);
        if (hit) cached = await hit.json().catch(() => null);
        if (cached && Date.now() - cached.fetchedAt < 300000) {
          return reply(200, { ...cached, source: 'snapshot', reason: 'recent' });
        }
      }
      const result = await fetchList(fullId, controller.signal);
      if (cache && ctx) {
        const copy = Response.json(result, { headers: { 'Cache-Control': 'public, max-age=3600' } });
        ctx.waitUntil(cache.put(key, copy).catch(() => {}));
      }
      return reply(200, result);
    } catch (error) {
      const blocked = error.message === 'google_challenge';
      const timeout = controller.signal.aborted;
      if (cached && (blocked || timeout || error.message === 'google_unavailable')) {
        return reply(200, { ...cached, source: 'snapshot', reason: 'upstream' });
      }
      if (blocked) {
        headers['Retry-After'] = '300';
        return reply(503, { error: 'google_challenge' });
      }
      return reply(timeout ? 504 : 502, { error: 'Google Maps list unavailable' });
    } finally {
      clearTimeout(timer);
    }
  },
};
