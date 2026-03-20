'use strict';

require('dotenv').config();

const express = require('express');
const axios = require('axios');

const app = express();
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// ────────────────────────────────────────────────────────────────
// Configuration – loaded from .env (see .env.example)
// ────────────────────────────────────────────────────────────────
const {
  AZURE_TENANT_ID,
  AZURE_CLIENT_ID,
  AZURE_CLIENT_SECRET,
  AZURE_API_SCOPE,
  BROKER_PORT = 3000,
} = process.env;

if (!AZURE_TENANT_ID || !AZURE_CLIENT_ID || !AZURE_CLIENT_SECRET || !AZURE_API_SCOPE) {
  console.error(
    '[broker] ERROR: One or more required environment variables are missing.\n' +
    '         Please copy .env.example to .env and fill in the values.\n' +
    '         Required: AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET, AZURE_API_SCOPE',
  );
  process.exit(1);
}

const AZURE_AUTH_BASE =
  `https://login.microsoftonline.com/${AZURE_TENANT_ID}/oauth2/v2.0`;

const BROKER_URL = `http://localhost:${BROKER_PORT}`;
const BROKER_CALLBACK = `${BROKER_URL}/callback`;

// ────────────────────────────────────────────────────────────────
// In-memory state store: maps OAuth `state` → original redirect_uri
// (suitable for local development; a real deployment would use a
//  persistent store such as Redis)
// ────────────────────────────────────────────────────────────────
const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const stateStore = new Map();

function storeState(state, redirectUri) {
  stateStore.set(state, { redirectUri, createdAt: Date.now() });
}

function consumeState(state) {
  const entry = stateStore.get(state);
  if (!entry) return null;
  stateStore.delete(state);
  // Reject stale entries
  if (Date.now() - entry.createdAt > STATE_TTL_MS) return null;
  return entry.redirectUri;
}

function purgeExpiredState() {
  const cutoff = Date.now() - STATE_TTL_MS;
  for (const [key, value] of stateStore.entries()) {
    if (value.createdAt < cutoff) stateStore.delete(key);
  }
}

// ────────────────────────────────────────────────────────────────
// Route: OAuth 2.0 Authorization Server Metadata (RFC 8414)
//
// MCP Inspector (and any OAuth-aware client) can discover the
// broker's endpoints here instead of calling Azure AD directly.
// ────────────────────────────────────────────────────────────────
app.get('/.well-known/oauth-authorization-server', (_req, res) => {
  res.json({
    issuer: BROKER_URL,
    authorization_endpoint: `${BROKER_URL}/authorize`,
    token_endpoint: `${BROKER_URL}/token`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
  });
});

// ────────────────────────────────────────────────────────────────
// Route: Authorization endpoint
//
// MCP Inspector sends the user here to start the OAuth flow.
// The broker:
//   1. Saves the inspector's redirect_uri keyed by `state`
//   2. Rewrites `scope`/`resource` to the Azure AD API scope
//   3. Replaces `redirect_uri` with the broker's own callback URL
//   4. Forwards the request to Azure AD
// ────────────────────────────────────────────────────────────────
app.get('/authorize', (req, res) => {
  const {
    response_type,
    redirect_uri,
    state,
    code_challenge,
    code_challenge_method,
  } = req.query;

  if (!redirect_uri || !state) {
    return res
      .status(400)
      .send('Missing required parameters: redirect_uri and state are required.');
  }

  purgeExpiredState();
  storeState(state, redirect_uri);

  const params = new URLSearchParams({
    response_type: response_type || 'code',
    client_id: AZURE_CLIENT_ID,
    redirect_uri: BROKER_CALLBACK,
    scope: AZURE_API_SCOPE,
    state,
  });

  // Forward PKCE parameters when provided by the client (RFC 7636)
  if (code_challenge) {
    params.set('code_challenge', code_challenge);
    params.set('code_challenge_method', code_challenge_method || 'S256');
  }

  const azureAuthUrl = `${AZURE_AUTH_BASE}/authorize?${params.toString()}`;
  console.log(`[broker] /authorize → redirecting to Azure AD (state=${state})`);
  return res.redirect(azureAuthUrl);
});

// ────────────────────────────────────────────────────────────────
// Route: OAuth callback
//
// Azure AD redirects here after the user authenticates.
// The broker looks up the original redirect_uri for the given
// `state` value and forwards the authorization code back to
// MCP Inspector.
// ────────────────────────────────────────────────────────────────
app.get('/callback', (req, res) => {
  const { code, state, error, error_description } = req.query;

  if (!state) {
    return res.status(400).send('Missing state parameter in callback.');
  }

  const originalRedirectUri = consumeState(state);
  if (!originalRedirectUri) {
    return res
      .status(400)
      .send('Invalid or expired state. Please restart the authentication flow.');
  }

  const params = new URLSearchParams({ state });
  if (code) {
    params.set('code', code);
  } else if (error) {
    params.set('error', error);
    if (error_description) params.set('error_description', error_description);
  }

  const callbackUrl = `${originalRedirectUri}?${params.toString()}`;
  console.log(`[broker] /callback → forwarding to MCP Inspector (state=${state})`);
  return res.redirect(callbackUrl);
});

// ────────────────────────────────────────────────────────────────
// Route: Token endpoint
//
// MCP Inspector exchanges the authorization code for tokens here.
// The broker:
//   1. Forwards the request to Azure AD's token endpoint
//   2. Injects the real client_id, client_secret, and API scope
//   3. Ensures redirect_uri matches the one used in /authorize
//   4. Returns Azure AD's token response to MCP Inspector
// ────────────────────────────────────────────────────────────────
app.post('/token', async (req, res) => {
  const {
    grant_type,
    code,
    code_verifier,
    refresh_token,
  } = req.body;

  const tokenParams = new URLSearchParams({
    grant_type: grant_type || 'authorization_code',
    client_id: AZURE_CLIENT_ID,
    client_secret: AZURE_CLIENT_SECRET,
    redirect_uri: BROKER_CALLBACK,
    scope: AZURE_API_SCOPE,
  });

  if (code) tokenParams.set('code', code);
  if (code_verifier) tokenParams.set('code_verifier', code_verifier);
  if (refresh_token) tokenParams.set('refresh_token', refresh_token);

  try {
    const response = await axios.post(
      `${AZURE_AUTH_BASE}/token`,
      tokenParams.toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
    );
    console.log(`[broker] /token → token issued (grant_type=${grant_type})`);
    return res.json(response.data);
  } catch (err) {
    const status = err.response?.status || 500;
    const data = err.response?.data || {
      error: 'token_exchange_failed',
      error_description: err.message,
    };
    console.error('[broker] /token → error from Azure AD:', data);
    return res.status(status).json(data);
  }
});

// ────────────────────────────────────────────────────────────────
// Start
// ────────────────────────────────────────────────────────────────
app.listen(BROKER_PORT, () => {
  console.log('');
  console.log('╔══════════════════════════════════════════════════════════╗');
  console.log('║        Azure AD OAuth Broker for MCP Inspector           ║');
  console.log('╠══════════════════════════════════════════════════════════╣');
  console.log(`║  Listening on : ${BROKER_URL.padEnd(42)}║`);
  console.log(`║  Discovery    : ${(BROKER_URL + '/.well-known/oauth-authorization-server').padEnd(42)}║`);
  console.log(`║  Authorize    : ${(BROKER_URL + '/authorize').padEnd(42)}║`);
  console.log(`║  Token        : ${(BROKER_URL + '/token').padEnd(42)}║`);
  console.log(`║  Callback     : ${BROKER_CALLBACK.padEnd(42)}║`);
  console.log('╚══════════════════════════════════════════════════════════╝');
  console.log('');
});
