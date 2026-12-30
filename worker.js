/**
 * Cloudflare Worker Entrypoint (_worker.js)
 *
 * Serves static assets (index.html, etc.) via env.ASSETS and handles
 * /api/gemini server-side so GEMINI_API_KEY remains hidden on Cloudflare.
 */

const DEFAULT_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-flash-latest',
  'gemini-3.5-flash',
  'gemini-2.5-flash'
];

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

async function handleGeminiApi(request, env) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const apiKey = (env.GEMINI_API_KEY || '').trim();

  if (request.method === 'GET') {
    return new Response(
      JSON.stringify({
        ok: Boolean(apiKey),
        configured: Boolean(apiKey),
        message: apiKey
          ? 'Cloudflare Worker GEMINI_API_KEY is configured.'
          : 'GEMINI_API_KEY secret/variable is missing in Cloudflare Worker settings.'
      }),
      {
        status: apiKey ? 200 : 503,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      }
    );
  }

  if (request.method !== 'POST') {
    return new Response(
      JSON.stringify({ error: { code: 405, message: 'Method not allowed' } }),
      { status: 405, headers: { 'Content-Type': 'application/json', ...CORS_HEADERS } }
    );
  }

  if (!apiKey) {
    return new Response(
      JSON.stringify({
        error: {
          code: 503,
          status: 'MISSING_SERVER_API_KEY',
          message: 'Cloudflare 환경 변수(Variables and Secrets)에 GEMINI_API_KEY가 아직 설정되지 않았습니다.'
        }
      }),
      {
        status: 503,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      }
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response(
      JSON.stringify({ error: { code: 400, message: 'Invalid JSON request body.' } }),
      { status: 400, headers: { 'Content-Type': 'application/json', ...CORS_HEADERS } }
    );
  }

  const payload = body && body.payload ? body.payload : body;
  const requestedModel =
    body && typeof body.model === 'string' && body.model.trim()
      ? body.model.trim()
      : null;

  const modelsToTry = requestedModel
    ? [requestedModel, ...DEFAULT_MODELS.filter((m) => m !== requestedModel)]
    : DEFAULT_MODELS;

  let lastStatus = 502;
  let lastErrorBody = null;

  for (const model of modelsToTry) {
    const upstreamUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    try {
      const upstreamRes = await fetch(upstreamUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      const text = await upstreamRes.text();
      if (upstreamRes.ok) {
        return new Response(text, {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'X-Gemini-Model': model,
            ...CORS_HEADERS
          }
        });
      }

      lastStatus = upstreamRes.status;
      lastErrorBody = text;

      if (upstreamRes.status === 401 || upstreamRes.status === 403) {
        break;
      }
    } catch (err) {
      lastStatus = 502;
      lastErrorBody = JSON.stringify({
        error: { message: err?.message || 'Upstream fetch failed' }
      });
    }
  }

  return new Response(
    lastErrorBody ||
      JSON.stringify({ error: { code: lastStatus, message: 'Gemini upstream call failed' } }),
    {
      status: lastStatus,
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    }
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/gemini') {
      return handleGeminiApi(request, env);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('Static assets binding not configured.', { status: 404 });
  }
};
