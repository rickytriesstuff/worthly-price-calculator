const MODEL = 'gemini-3.5-flash-lite';
const MAX_BASE64_LENGTH = 16 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
]);
const PROMPT =
  'You are a practical secondhand-market pricing assistant. Identify the main item in the image and estimate (1) a realistic current used resale price range in USD for an ordinary local marketplace and (2) a realistic brand-new retail price in USD for the same item. Consider visible condition, typical age, demand, and comparable goods; do not claim certainty or invent exact listings. If an exact model cannot be identified, estimate from the closest recognizable product category and clearly keep the value conservative. Return strictly valid JSON only, with exactly these keys and types: "itemName" (string), "condition" (one of "New", "Like New", "Good", "Fair"), "minPrice" (number), "maxPrice" (number), "newRetailPrice" (number), "currency" (exactly "USD"), "valueFactors" (array of exactly 3 short bullet strings, without bullet characters), and "resellTips" (array of exactly 2 short tips). Prices must be non-negative numbers and maxPrice must be at least minPrice. Do not include markdown or any text outside the JSON.';

type Condition = 'New' | 'Like New' | 'Good' | 'Fair';

type Estimate = {
  itemName: string;
  condition: Condition;
  minPrice: number;
  maxPrice: number;
  newRetailPrice: number;
  currency: 'USD';
  valueFactors: string[];
  resellTips: string[];
};

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: corsHeaders,
  });
}

function isStringArray(value: unknown, expectedLength: number): value is string[] {
  return (
    Array.isArray(value) &&
    value.length === expectedLength &&
    value.every((item) => typeof item === 'string' && item.trim().length > 0)
  );
}

function parseEstimate(value: unknown): Estimate | null {
  if (!value || typeof value !== 'object') return null;
  const result = value as Record<string, unknown>;
  const conditions: Condition[] = ['New', 'Like New', 'Good', 'Fair'];

  if (
    typeof result.itemName !== 'string' ||
    !result.itemName.trim() ||
    typeof result.condition !== 'string' ||
    !conditions.includes(result.condition as Condition) ||
    typeof result.minPrice !== 'number' ||
    !Number.isFinite(result.minPrice) ||
    result.minPrice < 0 ||
    typeof result.maxPrice !== 'number' ||
    !Number.isFinite(result.maxPrice) ||
    result.maxPrice < result.minPrice ||
    typeof result.newRetailPrice !== 'number' ||
    !Number.isFinite(result.newRetailPrice) ||
    result.newRetailPrice < 0 ||
    result.currency !== 'USD' ||
    !isStringArray(result.valueFactors, 3) ||
    !isStringArray(result.resellTips, 2)
  ) {
    return null;
  }

  return {
    itemName: result.itemName.trim(),
    condition: result.condition as Condition,
    minPrice: result.minPrice,
    maxPrice: result.maxPrice,
    newRetailPrice: result.newRetailPrice,
    currency: 'USD',
    valueFactors: result.valueFactors.map((factor) => factor.trim()),
    resellTips: result.resellTips.map((tip) => tip.trim()),
  };
}

function getTextFromGeminiResponse(value: unknown): string | null {
  if (!value || typeof value !== 'object' || !('candidates' in value)) {
    return null;
  }
  const candidates = value.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const firstCandidate = candidates[0];
  if (!firstCandidate || typeof firstCandidate !== 'object' || !('content' in firstCandidate)) {
    return null;
  }
  const content = firstCandidate.content;
  if (!content || typeof content !== 'object' || !('parts' in content)) {
    return null;
  }
  const parts = content.parts;
  if (!Array.isArray(parts)) return null;
  const text = parts
    .filter(
      (part): part is { text: string } =>
        Boolean(part) &&
        typeof part === 'object' &&
        'text' in part &&
        typeof part.text === 'string',
    )
    .map((part) => part.text)
    .join('');
  return text || null;
}

async function handleRequest(request: Request): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed.' }, 405);
  }

  const contentLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_BASE64_LENGTH + 16_384) {
    return jsonResponse({ error: 'The image is too large.' }, 413);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Request body must be valid JSON.' }, 400);
  }
  if (!body || typeof body !== 'object') {
    return jsonResponse({ error: 'Request body must be a JSON object.' }, 400);
  }

  const input = body as Record<string, unknown>;
  if (
    typeof input.imageBase64 !== 'string' ||
    input.imageBase64.length === 0 ||
    input.imageBase64.length > MAX_BASE64_LENGTH ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      input.imageBase64,
    )
  ) {
    return jsonResponse({ error: 'A valid base64 image is required.' }, 400);
  }
  if (
    typeof input.mimeType !== 'string' ||
    !ALLOWED_MIME_TYPES.has(input.mimeType.toLowerCase())
  ) {
    return jsonResponse({ error: 'The image type is not supported.' }, 400);
  }

  // @ts-ignore Deno is provided by the Supabase Edge Runtime.
  const apiKey = Deno.env.get('GEMINI_API_KEY');
  if (!apiKey) {
    console.error('GEMINI_API_KEY is not configured for the valuate-item function.');
    return jsonResponse({ error: 'Valuation service is not configured.' }, 500);
  }

  let geminiResponse: Response;
  try {
    geminiResponse = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [
                { text: PROMPT },
                {
                  inlineData: {
                    mimeType: input.mimeType.toLowerCase(),
                    data: input.imageBase64,
                  },
                },
              ],
            },
          ],
          generationConfig: { responseMimeType: 'application/json' },
        }),
      },
    );
  } catch {
    console.error('Could not reach the Gemini API.');
    return jsonResponse({ error: 'The valuation service is temporarily unavailable.' }, 502);
  }

  if (!geminiResponse.ok) {
    console.error(`Gemini API returned HTTP ${geminiResponse.status}.`);
    return jsonResponse({ error: 'The valuation service could not analyze this image.' }, 502);
  }

  let geminiPayload: unknown;
  try {
    geminiPayload = await geminiResponse.json();
  } catch {
    return jsonResponse({ error: 'The valuation service returned an unreadable response.' }, 502);
  }

  const responseText = getTextFromGeminiResponse(geminiPayload);
  if (!responseText) {
    return jsonResponse({ error: 'The AI did not return an estimate. Please try another photo.' }, 502);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(responseText);
  } catch {
    return jsonResponse({ error: 'The AI returned an unreadable estimate. Please try again.' }, 502);
  }

  const estimate = parseEstimate(parsed);
  if (!estimate) {
    return jsonResponse({ error: 'The AI estimate did not match the required format.' }, 502);
  }

  return jsonResponse(estimate);
}

// @ts-ignore Deno is provided by the Supabase Edge Runtime.
Deno.serve(handleRequest);
