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

const tripHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};
function tripReply(status, body) {
  return body ? Response.json(body, { status, headers: tripHeaders }) : new Response(null, { status, headers: tripHeaders });
}

const hex = bytes => Array.from(bytes, x => x.toString(16).padStart(2, '0')).join('');
const newKey = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const keyHash = async key => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))));

function validTrip(t) {
  const num = (v, min, max) => Number.isFinite(v) && v >= min && v <= max;
  const opt = (v, min, max) => v == null || num(v, min, max);
  const str = (v, max) => typeof v === 'string' && v.length <= max;
  const fields = (v, names) => v && typeof v === 'object' && !Array.isArray(v) &&
    Object.keys(v).every(k => names.includes(k));
  if (!fields(t, ['cap','rate','start','speed','departure','rateMode','driveRate','stops']) ||
      !num(t.cap,1,1000) || !num(t.rate,1,1000) || !num(t.start,0,100) || !num(t.speed,1,500) ||
      !str(t.departure,5) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(t.departure) ||
      ![undefined,'plan','average','custom'].includes(t.rateMode) || !opt(t.driveRate,1,100) ||
      !Array.isArray(t.stops) || t.stops.length < 2 || t.stops.length > 200) return false;
  return t.stops.every((p,i) =>
    fields(p,['name','lat','lon','km','source','target','rest','at','actual','after','plug','verified','left']) &&
    str(p.name,300) && p.name.trim() && (p.source == null || str(p.source,150)) &&
    opt(p.lat,-90,90) && opt(p.lon,-180,180) && num(p.km,0,50000) &&
    opt(p.rest,0,10080) && opt(p.target,0,100) && opt(p.actual,0,100) && opt(p.after,0,100) &&
    (p.verified == null || typeof p.verified === 'boolean') &&
    ['at','plug','left'].every(k => opt(p[k],0,1e14)) &&
    (!p.at || !i || t.stops[i-1].at) && (!p.plug || p.at) && (!p.left || p.plug));
}

async function tripBody(request, removing=false) {
  if (!/^application\/json(?:;|$)/i.test(request.headers.get('Content-Type') || '')) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  let size = 0, raw = '';
  const decoder = new TextDecoder();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 96000) { await reader.cancel(); return null; }
    raw += decoder.decode(value, { stream:true });
  }
  try {
    const data = JSON.parse(raw + decoder.decode());
    if (removing || validTrip(data?.trip)) return data;
  } catch {}
  return null;
}

// Bind a D1 database as TRIPS. No trip listing or account-wide read endpoint.
async function handleTrips(request, env, path) {
  const method = request.method;
  if (method === 'OPTIONS') return tripReply(204);
  const create = path === '/trips' && method === 'POST';
  if (!create && (!/^\/trips\/[a-f0-9]{64}$/.test(path) || !['GET','PUT','DELETE'].includes(method)))
    return tripReply(405, { error:'method' });
  const db = env.TRIPS;
  if (!db) return tripReply(503, { error:'Bind a D1 database as TRIPS' });
  const ip = request.headers.get('CF-Connecting-IP');
  if (create && ip && retryAfter('trip:' + ip)) return tripReply(429, { error:'rate' });
  if (create) {
    const body = await tripBody(request);
    if (!body) return tripReply(400, { error:'trip' });
    const id = newKey(), owner = newKey(), view = newKey();
    await db.prepare('CREATE TABLE IF NOT EXISTS ev_trips (id TEXT PRIMARY KEY, owner_hash TEXT NOT NULL, view_key TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL)').run();
    await db.prepare('INSERT INTO ev_trips VALUES (?,?,?,1,?)')
      .bind(id, await keyHash(owner), view, JSON.stringify(body.trip)).run();
    return tripReply(201, { id, owner, view, revision:1 });
  }
  const auth = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get('Authorization') || '');
  if (!auth) return tripReply(403, { error:'access' });
  const id = path.slice(7);
  const row = await db.prepare('SELECT * FROM ev_trips WHERE id=?').bind(id).first();
  if (!row) return tripReply(404, { error:'missing' });
  const owner = await keyHash(auth[1]) === row.owner_hash;
  if (!owner && (method !== 'GET' || auth[1] !== row.view_key)) return tripReply(403, { error:'access' });
  if (method === 'GET') return tripReply(200, {
    trip:JSON.parse(row.payload), revision:row.revision, ...(owner ? { view:row.view_key } : {}),
  });
  const body = await tripBody(request, method === 'DELETE');
  if (!body || !Number.isSafeInteger(body.revision)) return tripReply(400, { error:'data' });
  const result = method === 'DELETE'
    ? await db.prepare('DELETE FROM ev_trips WHERE id=? AND revision=?').bind(id,body.revision).run()
    : await db.prepare('UPDATE ev_trips SET payload=?, revision=revision+1 WHERE id=? AND revision=?')
        .bind(JSON.stringify(body.trip),id,body.revision).run();
  if (!result.meta.changes) return tripReply(409, { error:'stale' });
  return tripReply(200, { revision:body.revision+1 });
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
    if (url.pathname === '/trips' || url.pathname.startsWith('/trips/')) {
      try { return await handleTrips(request, env, url.pathname); }
      catch { return tripReply(503, { error:'Trip storage unavailable' }); }
    }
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
