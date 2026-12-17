'use strict';
// OAuth 2.0 for Google Workspace / Gmail and Microsoft 365 / Outlook mailboxes.
// Tokens are used for IMAP + SMTP (XOAUTH2), so both providers share one transport implementation.
const PROVIDERS = {
  gmail: {
    label: 'Google Workspace / Gmail',
    clientId: () => process.env.GOOGLE_CLIENT_ID || '',
    clientSecret: () => process.env.GOOGLE_CLIENT_SECRET || '',
    authUrl: () => 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: () => 'https://oauth2.googleapis.com/token',
    scope: 'openid email https://mail.google.com/',
    extra: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' },
  },
  microsoft: {
    label: 'Microsoft 365 / Outlook',
    clientId: () => process.env.MICROSOFT_CLIENT_ID || '',
    clientSecret: () => process.env.MICROSOFT_CLIENT_SECRET || '',
    tenant: () => (process.env.MICROSOFT_TENANT || 'common').replace(/[^a-zA-Z0-9.-]/g, ''),
    authUrl() { return `https://login.microsoftonline.com/${this.tenant()}/oauth2/v2.0/authorize`; },
    tokenUrl() { return `https://login.microsoftonline.com/${this.tenant()}/oauth2/v2.0/token`; },
    scope: 'openid email profile offline_access https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send',
    extra: { prompt: 'select_account' },
  },
};

function configured(provider) {
  const p = PROVIDERS[provider];
  return Boolean(p && p.clientId() && p.clientSecret());
}

function authorizationUrl(provider, { state, redirectUri, loginHint }) {
  const p = PROVIDERS[provider];
  const params = new URLSearchParams({
    client_id: p.clientId(), redirect_uri: redirectUri, response_type: 'code', scope: p.scope, state, ...p.extra,
  });
  if (loginHint) params.set('login_hint', loginHint);
  return `${p.authUrl()}?${params}`;
}

async function tokenRequest(provider, form) {
  const p = PROVIDERS[provider];
  const body = new URLSearchParams({ client_id: p.clientId(), client_secret: p.clientSecret(), ...form });
  const r = await fetch(p.tokenUrl(), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body });
  const json = await r.json().catch(() => ({}));
  if (!r.ok || !json.access_token) {
    throw new Error(`${p.label} token request failed: ${json.error_description || json.error || r.status}`);
  }
  return json;
}

// Decodes (without verifying) the ID token received directly from the provider's token endpoint over TLS.
function idTokenClaims(idToken) {
  try {
    return JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8'));
  } catch (_) {
    return {};
  }
}

async function exchangeCode(provider, code, redirectUri) {
  const t = await tokenRequest(provider, { grant_type: 'authorization_code', code, redirect_uri: redirectUri });
  const claims = idTokenClaims(t.id_token);
  return {
    email: String(claims.email || claims.preferred_username || claims.upn || '').toLowerCase(),
    name: claims.name || '',
    tokens: {
      access_token: t.access_token,
      refresh_token: t.refresh_token || '',
      expires_at: Date.now() + (Number(t.expires_in) || 3600) * 1000,
      scope: t.scope || '',
    },
  };
}

async function refresh(provider, refreshToken) {
  if (!refreshToken) throw new Error('No refresh token stored — reconnect this account.');
  const t = await tokenRequest(provider, { grant_type: 'refresh_token', refresh_token: refreshToken });
  return {
    access_token: t.access_token,
    refresh_token: t.refresh_token || refreshToken,
    expires_at: Date.now() + (Number(t.expires_in) || 3600) * 1000,
    scope: t.scope || '',
  };
}

module.exports = { PROVIDERS, configured, authorizationUrl, exchangeCode, refresh, idTokenClaims };
