const FALLBACK_SUPABASE_URL = 'https://neofgmovasytkxmfkwbg.supabase.co';
const FALLBACK_SUPABASE_PUBLISHABLE_KEY =
  'sb_publishable_rv0PJVZoO8vvzJ5fpJ9r0w_6TYMyXyp';

const supabaseUrl =
  process.env.EXPO_PUBLIC_SUPABASE_URL?.trim() || FALLBACK_SUPABASE_URL;
const supabasePublishableKey =
  process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim() ||
  FALLBACK_SUPABASE_PUBLISHABLE_KEY;

function getErrorMessage(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || !('error' in payload)) {
    return null;
  }
  return typeof payload.error === 'string' ? payload.error : null;
}

export async function requestItemValuation(
  imageBase64: string,
  mimeType: string,
): Promise<unknown> {
  const response = await fetch(
    `${supabaseUrl.replace(/\/+$/, '')}/functions/v1/valuate-item`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: supabasePublishableKey,
      },
      body: JSON.stringify({ imageBase64, mimeType }),
    },
  );

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error('The valuation service returned an unreadable response.');
  }

  if (!response.ok) {
    throw new Error(
      getErrorMessage(payload) ??
        `The valuation service could not complete the request (${response.status}).`,
    );
  }

  return payload;
}
