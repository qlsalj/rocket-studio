// Rocket Studio subscription Worker (uploaded to the user's own Cloudflare account).
//
// GET /<token>/shadowrocket.conf  → Shadowrocket config, only for a Shadowrocket User-Agent
// GET /<token>/mihomo.yaml        → Mihomo config, only for a Mihomo / Clash-family User-Agent
//
// The KV key is sha256(<token>) + ":" + format, so the KV listing in the dashboard never shows a
// working link. Anything else (wrong token, wrong client, unknown path, other methods) is a plain
// 404, the same for every case, so a probe learns nothing.

const FILES = {
  'shadowrocket.conf': {
    format: 'shadowrocket',
    ua: /shadowrocket/i,
    type: 'text/plain; charset=utf-8',
  },
  'mihomo.yaml': {
    format: 'mihomo',
    ua: /mihomo|clash|stash/i,
    type: 'text/yaml; charset=utf-8',
  },
};

const PATH = /^\/([A-Za-z0-9_-]{32,128})\/([a-z.]+)$/;

function notFound() {
  return new Response('Not Found', {
    status: 404,
    headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' },
  });
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export default {
  async fetch(request, env) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return notFound();
    const match = PATH.exec(new URL(request.url).pathname);
    if (!match) return notFound();
    const file = FILES[match[2]];
    if (!file) return notFound();
    if (!file.ua.test(request.headers.get('user-agent') || '')) return notFound();
    const body = await env.SUBS.get(`${await sha256Hex(match[1])}:${file.format}`);
    if (body === null) return notFound();
    return new Response(request.method === 'HEAD' ? null : body, {
      headers: {
        'content-type': file.type,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-robots-tag': 'noindex',
      },
    });
  },
};
