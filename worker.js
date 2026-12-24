// Cloudflare ES module. Runtime secrets: PROXY_TOKEN and LIST_CONFIG.
// LIST_CONFIG is JSON with id, short, name and optional places [{name,lat,lon}].
const allowedOrigins = new Set([
  'https://voltpath-wang-saphung-ubon.soul-master.chatgpt.site',
  'null', // Local HTML files
]);
const validId = /^[A-Za-z0-9_-]{10,80}$/;
const maxBytes = 3 * 1024 * 1024;

function validPlace(p) {
  return typeof p?.name === 'string' && p.name.trim().length > 0 &&
    p.name.length <= 200 && !/[<>\x00-\x1f]/.test(p.name) &&
    Number.isFinite(p.lat) && Math.abs(p.lat) <= 90 &&
    Number.isFinite(p.lon) && Math.abs(p.lon) <= 180 &&
    (p.lat !== 0 || p.lon !== 0);
}

function parseConfig(raw) {
  try {
    const { id, short, name, places = [] } = JSON.parse(raw);
    if (typeof id !== 'string' || !validId.test(id)) return null;
    if (typeof short !== 'string' || !validId.test(short)) return null;
    if (typeof name !== 'string' || !name.trim()) return null;
    if (!Array.isArray(places) || places.length > 300 || !places.every(validPlace)) return null;
    return { id, short, name, places };
  } catch {
    return null;
  }
}

// Read data only. The public page format can change.
function extract(html) {
  const result = new Map();
  function add(place) {
    if (result.size < 300 && validPlace(place)) {
      result.set(place.lat + ',' + place.lon, place);
    }
  }
  const jsonScripts = /<script[^>]{0,300}type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(jsonScripts)) {
    try {
      const doc = JSON.parse(match[1]);
      for (const entry of doc.itemListElement || []) {
        const p = entry.item || entry;
        if (p.geo?.latitude == null || p.geo.longitude == null) continue;
        add({ name: p.name, lat: Number(p.geo.latitude), lon: Number(p.geo.longitude) });
      }
    } catch {
      continue;
    }
  }
  const marker = /(?:window\.)?APP_INITIALIZATION_STATE\s*=\s*/.exec(html);
  if (!marker) return [...result.values()];
  const start = marker.index + marker[0].length;
  const end = html.indexOf('</script>', start);
  const block = html.slice(start, end < 0 ? undefined : end);
  const cut = block.search(/;\s*(?:window\.|var |$)/);
  try {
    const state = JSON.parse(cut < 0 ? block : block.slice(0, cut));
    const raw = state?.[3]?.[6];
    const model = typeof raw === 'string' ? JSON.parse(raw.replace(/^\)\]\}'\s*/, '')) : raw;
    const entries = model?.[0]?.[1];
    if (Array.isArray(entries)) {
      for (const row of entries.slice(0, 300)) {
        const place = row?.[2];
        const coords = place?.[1];
        if (Array.isArray(coords)) add({ name: place[2], lat: coords[2], lon: coords[3] });
      }
    }
  } catch {
    // Keep any valid structured data from the page.
  }
  return [...result.values()];
}

async function fetchList(id) {
  // Only the validated server-side list ID enters the upstream URL.
  const url = 'https://www.google.com/maps/@16.3738683,102.3526007,10z/data=!4m2!11m1!2s' + id + '?hl=th';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9500);
  try {
    const response = await fetch(url, {
      redirect: 'manual',
      headers: { Accept: 'text/html' },
      signal: controller.signal,
    });
    if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('text/html') ||
        Number(response.headers.get('content-length')) > maxBytes) {
      await response.body?.cancel();
      return [];
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let html = '';
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return [];
      }
      html += decoder.decode(value, { stream: true });
    }
    return extract(html + decoder.decode());
  } finally {
    clearTimeout(timer);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      Vary: 'Origin',
    };
    const reply = (status, data) => new Response(data ? JSON.stringify(data) : null, { status, headers });
    if (origin !== null) {
      if (!allowedOrigins.has(origin)) return reply(403, { error: 'origin' });
      headers['Access-Control-Allow-Origin'] = origin;
    }
    if (url.pathname !== '/list') return reply(404, { error: 'path' });
    if (request.method === 'OPTIONS') {
      headers['Access-Control-Allow-Methods'] = 'GET';
      headers['Access-Control-Allow-Headers'] = 'Authorization';
      return reply(204);
    }
    if (request.method !== 'GET' || request.body) return reply(405, { error: 'GET only' });
    if (!env.PROXY_TOKEN || env.PROXY_TOKEN.length < 32) return reply(503, { error: 'PROXY_TOKEN' });
    if (request.headers.get('Authorization') !== 'Bearer ' + env.PROXY_TOKEN) {
      return reply(401, { error: 'token' });
    }
    const id = url.searchParams.get('listId');
    if (!id || !validId.test(id) || url.search !== '?listId=' + id) {
      return reply(400, { error: 'listId only' });
    }
    const list = parseConfig(env.LIST_CONFIG);
    if (!list) return reply(503, { error: 'LIST_CONFIG' });
    if (id !== list.id && id !== list.short) return reply(403, { error: 'list not allowed' });

    const places = await fetchList(list.id).catch(() => []);
    if (places.length && places.length >= list.places.length) {
      return reply(200, { source: 'live', list: list.name, places });
    }
    if (list.places.length) return reply(200, { source: 'snapshot', list: list.name, places: list.places });
    return reply(502, { error: 'list unavailable' });
  },
};
