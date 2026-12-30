/**
 * Cloudflare Pages Function: /api/gemini
 *
 * Hides the server-side GEMINI_API_KEY in Cloudflare Environment Variables so
 * students/users do not need to enter their own API key in the browser.
 *
 * Required Cloudflare Pages Environment Variable:
 *   GEMINI_API_KEY = AIzaSy...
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

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequestGet(context) {
  const apiKey = (context.env.GEMINI_API_KEY || '').trim();
  return new Response(
    JSON.stringify({
      ok: Boolean(apiKey),
      configured: Boolean(apiKey),
      message: apiKey
        ? 'Cloudflare server GEMINI_API_KEY is configured.'
        : 'GEMINI_API_KEY environment variable is missing in Cloudflare Pages.'
    }),
    {
      status: apiKey ? 200 : 503,
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    }
  );
}

export async function onRequestPost(context) {
  const apiKey = (context.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    return new Response(
      JSON.stringify({
        error: {
          code: 503,
          status: 'MISSING_SERVER_API_KEY',
          message: 'Cloudflare Pages 환경 변수에 GEMINI_API_KEY가 아직 설정되지 않았습니다.'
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
    body = await context.request.json();
  } catch {
    return new Response(
      JSON.stringify({ error: { code: 400, message: 'Invalid JSON request body.' } }),
      { status: 400, headers: { 'Content-Type': 'application/json', ...CORS_HEADERS } }
    );
  }

  // Support either { payload, model } wrapper or raw Gemini generateContent payload
  const payload = body && body.payload ? body.payload : body;
  const requestedModel = body && typeof body.model === 'string' && body.model.trim()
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

      // Invalid key / permission error -> stop immediately
      if (upstreamRes.status === 401 || upstreamRes.status === 403) {
        break;
      }
      // Otherwise (404 model not found, 429 quota, 5xx) -> try next fallback model
    } catch (err) {
      lastStatus = 502;
      lastErrorBody = JSON.stringify({ error: { message: err?.message || 'Upstream fetch failed' } });
    }
  }

  return new Response(
    lastErrorBody || JSON.stringify({ error: { code: lastStatus, message: 'Gemini upstream call failed' } }),
    {
      status: lastStatus,
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    }
  );
}
