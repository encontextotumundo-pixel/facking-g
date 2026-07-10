'use strict';

const express = require('express');
const app = express();
const PORT = process.env.PORT || 3000;

// CORS — 7.html can live on blob storage, localhost, anywhere
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// In-memory BIN cache: key=bin8 → {data, ts}
const cache = new Map();
const CACHE_TTL = 24 * 60 * 60 * 1000; // 24 h

// ─── Helpers ─────────────────────────────────────────────────────────────────
async function fetchJSON(url, opts = {}, ms = 5000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, {
      ...opts,
      signal: ctrl.signal,
      headers: { 'User-Agent': 'bin-proxy/1.0', ...(opts.headers || {}) }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

const slug = (s) => (s || '').toLowerCase().trim().replace(/\s+/g, '-');

// ─── API Adapters (queried in parallel; first success wins) ──────────────────
const APIS = [
  {
    name: 'binlist',
    lookup: async (bin) => {
      const d = await fetchJSON(
        `https://lookup.binlist.net/${bin.slice(0, 6)}`,
        { headers: { 'Accept-Version': '3' } }
      );
      if (!d.bank?.name && !d.scheme) throw new Error('empty');
      return {
        bank:    slug(d.bank?.name),
        bankRaw: d.bank?.name  || null,
        scheme:  (d.scheme || '').toUpperCase() || null,
        type:    (d.type   || '').toLowerCase() || null,
        country: d.country?.alpha2 || null,
      };
    }
  },
  {
    name: 'handyapi',
    lookup: async (bin) => {
      const d = await fetchJSON(`https://data.handyapi.com/bin/${bin.slice(0, 6)}`);
      if (d.Status !== 'SUCCESS') throw new Error('no data');
      return {
        bank:    slug(d.Issuer),
        bankRaw: d.Issuer      || null,
        scheme:  (d.Scheme || '').toUpperCase() || null,
        type:    (d.Type   || '').toLowerCase() || null,
        country: d.CountryCode || null,
      };
    }
  },
  {
    name: 'bincodes',
    lookup: async (bin) => {
      const d = await fetchJSON(
        `https://api.bincodes.com/bin/?format=json&api_key=free&bin=${bin.slice(0, 6)}`
      );
      if (!d.bank) throw new Error('no bank');
      return {
        bank:    slug(d.bank),
        bankRaw: d.bank         || null,
        scheme:  (d.scheme || '').toUpperCase() || null,
        type:    (d.type   || '').toLowerCase() || null,
        country: d.country_code || null,
      };
    }
  },
  {
    name: 'bincheck',
    lookup: async (bin) => {
      const d = await fetchJSON(`https://bincheck.io/api/${bin.slice(0, 6)}`);
      if (!d.bank_name && !d.card_brand) throw new Error('no data');
      return {
        bank:    slug(d.bank_name),
        bankRaw: d.bank_name   || null,
        scheme:  (d.card_brand || '').toUpperCase() || null,
        type:    (d.card_type  || '').toLowerCase() || null,
        country: d.country_code || null,
      };
    }
  }
];

// ─── Routes ──────────────────────────────────────────────────────────────────
app.get('/', (_req, res) => {
  res.json({
    service:   'BIN Proxy API',
    version:   '1.0.0',
    endpoints: { health: '/health', lookup: '/bin/:bin' }
  });
});

app.get('/health', (_req, res) => {
  res.json({
    status:    'ok',
    uptime:    Math.floor(process.uptime()),
    cached:    cache.size,
    timestamp: new Date().toISOString()
  });
});

app.get('/bin/:bin', async (req, res) => {
  const bin = req.params.bin.replace(/\D/g, '');

  if (bin.length < 6) {
    return res.status(400).json({ error: 'BIN must be at least 6 digits' });
  }

  const key = bin.slice(0, 8);

  // Cache hit
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < CACHE_TTL) {
    return res.json({ ...hit.data, cached: true });
  }

  const t0 = Date.now();

  // Race all 4 APIs — Promise.any resolves on the first fulfilled promise
  const races = APIS.map(api =>
    api.lookup(bin).then(d => ({ ...d, source: api.name }))
  );

  try {
    const winner = await Promise.any(races);
    const response = {
      bin:       key,
      bank:      winner.bank    || null,
      bankRaw:   winner.bankRaw || null,
      scheme:    winner.scheme  || null,
      type:      winner.type    || null,
      country:   winner.country || null,
      source:    winner.source,
      latencyMs: Date.now() - t0,
      cached:    false
    };
    cache.set(key, { data: response, ts: Date.now() });
    res.json(response);
  } catch {
    res.status(404).json({ error: 'BIN not recognized by any source', bin: key });
  }
});

app.listen(PORT, () => {
  console.log(`BIN Proxy listening on :${PORT}`);

  // Auto-ping: evita que Render free tier duerma el servicio
  const selfUrl = process.env.RENDER_EXTERNAL_URL;
  const pingMs  = parseInt(process.env.PING_INTERVAL_MS || '5000', 10);

  if (selfUrl) {
    setInterval(() => {
      fetch(`${selfUrl}/health`)
        .then(r => { if (!r.ok) console.warn('[autopong] status inesperado:', r.status); })
        .catch(e => console.warn('[autopong] error:', e.message));
    }, pingMs);
    console.log(`[autopong] activo cada ${pingMs / 1000}s → ${selfUrl}/health`);
  } else {
    console.log('[autopong] RENDER_EXTERNAL_URL no definida — auto-ping inactivo (local dev)');
  }
});
