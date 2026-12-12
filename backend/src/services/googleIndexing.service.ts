import crypto from 'crypto';

interface IndexingCredentials {
  client_email?: string;
  private_key?: string;
}

let cachedToken: { token: string; expiresAt: number } | null = null;
const SEARCH_ORIGIN = 'https://www.orricaedge.com';

export function getGoogleJobUrl(slug: string): string {
  const canonicalSlug = slug.trim()
    .replace(/-copy(?:-\d+)?(?=-oe-|$)/gi, '')
    .replace(/-oe-(\d{4})-(\d+)$/i, (_, year, seq) => `-oe-${year}-${seq.padStart(5, '0')}`);
  return `${SEARCH_ORIGIN}/jobs/${encodeURIComponent(canonicalSlug)}`;
}

const getCredentials = (): IndexingCredentials | null => {
  const jsonEnv = process.env.GOOGLE_INDEXING_CREDENTIALS_JSON || process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON;
  if (jsonEnv) {
    try {
      const parsed = JSON.parse(jsonEnv);
      if (parsed.client_email && parsed.private_key) {
        return { client_email: parsed.client_email, private_key: parsed.private_key };
      }
    } catch {
      // Ignore JSON parse errors
    }
  }

  const client_email = process.env.GOOGLE_INDEXING_CLIENT_EMAIL || process.env.GOOGLE_CLIENT_EMAIL;
  const private_key = process.env.GOOGLE_INDEXING_PRIVATE_KEY || process.env.GOOGLE_PRIVATE_KEY;

  if (client_email && private_key) {
    return {
      client_email,
      private_key: private_key.replace(/\\n/g, '\n'),
    };
  }

  return null;
};

const getAccessToken = async (creds: IndexingCredentials): Promise<string | null> => {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.expiresAt > now + 60) {
    return cachedToken.token;
  }

  if (!creds.client_email || !creds.private_key) return null;

  try {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const claimSet = Buffer.from(
      JSON.stringify({
        iss: creds.client_email,
        scope: 'https://www.googleapis.com/auth/indexing',
        aud: 'https://oauth2.googleapis.com/token',
        exp: now + 3600,
        iat: now,
      })
    ).toString('base64url');

    const unsignedToken = `${header}.${claimSet}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(unsignedToken);
    const signature = signer.sign(creds.private_key, 'base64url');
    const jwt = `${unsignedToken}.${signature}`;

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: jwt,
      }),
    });

    if (!res.ok) {
      console.warn('[GOOGLE-INDEXING] Failed to get OAuth token:', res.status, await res.text());
      return null;
    }

    const data: any = await res.json();
    if (data.access_token) {
      cachedToken = {
        token: data.access_token,
        expiresAt: now + (data.expires_in || 3600),
      };
      return data.access_token;
    }
  } catch (err: any) {
    console.warn('[GOOGLE-INDEXING] Token request error:', err?.message || err);
  }

  return null;
};

export const publishGoogleIndexingUrl = async (
  url: string,
  type: 'URL_UPDATED' | 'URL_DELETED'
): Promise<void> => {
  const creds = getCredentials();
  if (!creds) {
    throw new Error('Google Indexing API credentials are not configured');
  }

  const token = await getAccessToken(creds);
  if (!token) throw new Error('Google Indexing API authentication failed');

  const res = await fetch('https://indexing.googleapis.com/v3/urlNotifications:publish', {
    method: 'POST',
    signal: AbortSignal.timeout(5000),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ url, type }),
  });
  if (!res.ok) {
    throw new Error(`Google Indexing API rejected the request (HTTP ${res.status})`);
  }
  console.log(`[GOOGLE-INDEXING] Successfully submitted ${type} for ${url}`);
};

function notifyJobUrl(slug: string, type: 'URL_UPDATED' | 'URL_DELETED') {
  if (!slug) return;
  const url = getGoogleJobUrl(slug);
  publishGoogleIndexingUrl(url, type).catch((error: unknown) => {
    console.warn('[GOOGLE-INDEXING] Notification failed:', url, error instanceof Error ? error.message : 'Request failed');
  });
}

export const notifyJobUrlUpdated = (slug: string): void => {
  notifyJobUrl(slug, 'URL_UPDATED');
};

export const notifyJobUrlDeleted = (slug: string): void => {
  notifyJobUrl(slug, 'URL_DELETED');
};

