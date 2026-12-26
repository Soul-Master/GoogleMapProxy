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

async function resolveListId(code, signal) {
  if (code.length !== 17) return code;
  const response = await fetch('https://maps.app.goo.gl/' + code, {
    redirect: 'manual',
    signal,
  });
  await response.body?.cancel();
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

async function fetchList(code, signal) {
  const id = await resolveListId(code, signal);
  if (!id || !validId.test(id)) return null;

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
    list: typeof list[4] === 'string' && list[4].trim() ? list[4] : 'Google Maps',
    places: [...places.values()],
    total: list[12] ?? list[8].length,
  };
}

export default {
  async fetch(request) {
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
    try {
      const result = await fetchList(id, controller.signal);
      if (!result) return reply(400, { error: 'Expected a shared Google Maps list' });
      return reply(200, result);
    } catch {
      return reply(controller.signal.aborted ? 504 : 502, { error: 'Google Maps list unavailable' });
    } finally {
      clearTimeout(timer);
    }
  },
};
