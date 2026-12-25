#!/usr/bin/env node
/**
 * Minimal GitHub App Identity-Only demo (RS256 JWT -> Installation Access Token -> [bot] comment -> Revoke).
 *
 * Uses only Node.js built-ins (node:crypto, node:fs, node:path, global fetch) — zero external packages.
 *
 * Run:
 *   node scripts/mint-token.js
 */

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const GITHUB_API_BASE = 'https://api.github.com';
const API_VERSION = '2022-11-28';

/**
 * Tiny zero-dependency .env loader.
 * Values already set in process.env take precedence over .env.
 */
function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) {
    return;
  }
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const eqIndex = line.indexOf('=');
    if (eqIndex === -1) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    // Strip matching surrounding quotes, if present
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

/**
 * Signs a short-lived GitHub App JWT with RS256.
 *
 * WHY THIS JWT CANNOT DIRECTLY READ/WRITE REPO CONTENTS:
 *   The App JWT only proves *identity* ("I hold the private key for this GitHub App").
 *   It has NO repository scope and NO installation context — a single GitHub App can be
 *   installed across many orgs/repos with different permission grants. Because of that,
 *   GitHub restricts App JWTs strictly to app-level endpoints (like /app and
 *   /app/installations/{id}/access_tokens). Trying to read files or post an issue
 *   comment with the App JWT directly returns 403 Forbidden.
 */
function createAppJwt(clientId, privateKeyPem) {
  const now = Math.floor(Date.now() / 1000);

  const header = {
    alg: 'RS256',
    typ: 'JWT',
  };

  const payload = {
    // 60 seconds in the past to allow for minor clock drift between client and GitHub
    iat: now - 60,
    // Maximum allowed lifetime is 10 minutes (600s) from iat -> now + 540s = 600s total
    exp: now + 9 * 60,
    // GitHub App Client ID (recommended over the legacy numeric App ID)
    iss: clientId,
  };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const signature = crypto
    .createSign('RSA-SHA256')
    .update(signingInput)
    .end()
    .sign(privateKeyPem);

  const jwt = `${signingInput}.${base64UrlEncode(signature)}`;
  return { jwt, header, payload };
}

/**
 * Exchanges the App JWT for a 1-hour Installation Access Token (`ghs_...`).
 *
 * WHY THE EXCHANGE STEP EXISTS:
 *   1. Authorization scoping: The exchange binds your App's identity to a specific
 *      *installation* (org/account + repos) and intersects what the App requested with
 *      what the installer actually approved.
 *   2. Blast-radius reduction: The private key never travels over the network and never
 *      needs to be handed to runtime workers. You mint short-lived (1 hr), revocable
 *      `ghs_...` tokens — optionally further narrowed to specific repos/permissions.
 *   3. Auditability: Actions taken with the installation token are attributed to
 *      `<app-slug>[bot]`, clearly separating automation from human user accounts.
 */
async function exchangeForInstallationToken(appJwt, installationId) {
  const url = `${GITHUB_API_BASE}/app/installations/${encodeURIComponent(installationId)}/access_tokens`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${appJwt}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': API_VERSION,
      'User-Agent': 'gh-app-playground-mint-token',
    },
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Failed to mint installation token (${res.status} ${res.statusText}): ${body}`);
  }

  return res.json();
}

async function createIssueComment(installationToken, repo, issueNumber, bodyText) {
  const url = `${GITHUB_API_BASE}/repos/${repo}/issues/${encodeURIComponent(issueNumber)}/comments`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${installationToken}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': API_VERSION,
      'Content-Type': 'application/json',
      'User-Agent': 'gh-app-playground-mint-token',
    },
    body: JSON.stringify({ body: bodyText }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Failed to create issue comment (${res.status} ${res.statusText}): ${body}`);
  }

  return res.json();
}

async function revokeInstallationToken(installationToken) {
  const url = `${GITHUB_API_BASE}/installation/token`;
  const res = await fetch(url, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${installationToken}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': API_VERSION,
      'User-Agent': 'gh-app-playground-mint-token',
    },
  });

  if (res.status !== 204) {
    const body = await res.text();
    throw new Error(`Failed to revoke installation token (${res.status} ${res.statusText}): ${body}`);
  }
}

async function main() {
  const repoRoot = path.resolve(__dirname, '..');
  loadDotEnv(path.join(repoRoot, '.env'));

  const clientId = process.env.GITHUB_APP_CLIENT_ID;
  const installationId = process.env.GITHUB_INSTALLATION_ID;
  const privateKeyPathRaw = process.env.GITHUB_PRIVATE_KEY_PATH;
  const repo = process.env.GITHUB_REPO || 'c2pig/gh-app-playground';
  const issueNumber = process.env.GITHUB_ISSUE_NUMBER;

  const missing = [];
  if (!clientId) missing.push('GITHUB_APP_CLIENT_ID');
  if (!installationId) missing.push('GITHUB_INSTALLATION_ID');
  if (!privateKeyPathRaw) missing.push('GITHUB_PRIVATE_KEY_PATH');
  if (!issueNumber) missing.push('GITHUB_ISSUE_NUMBER');

  if (missing.length > 0) {
    console.error(`Missing required environment variable(s): ${missing.join(', ')}`);
    console.error('Copy .env.example to .env and fill in your GitHub App values.');
    process.exitCode = 1;
    return;
  }

  const privateKeyPath = path.resolve(repoRoot, privateKeyPathRaw);
  if (!fs.existsSync(privateKeyPath)) {
    console.error(`Private key file not found: ${privateKeyPath}`);
    process.exitCode = 1;
    return;
  }

  const privateKeyPem = fs.readFileSync(privateKeyPath, 'utf8');

  // 1. Sign short-lived RS256 App JWT (identity only)
  const { jwt, header, payload } = createAppJwt(clientId, privateKeyPem);
  console.log('=== 1. Decoded App JWT ===');
  console.log('Header :', JSON.stringify(header, null, 2));
  console.log('Payload:', JSON.stringify(payload, null, 2));
  console.log(
    `Window : iat=${new Date(payload.iat * 1000).toISOString()} -> exp=${new Date(payload.exp * 1000).toISOString()} (${payload.exp - payload.iat}s)\n`
  );

  // 2. Exchange App JWT for a 1-hour Installation Access Token (scoped authorization)
  console.log(`=== 2. Exchanging JWT at /app/installations/${installationId}/access_tokens ===`);
  const tokenData = await exchangeForInstallationToken(jwt, installationId);
  const installationToken = tokenData.token;
  // Never print the raw secret token; show prefix and metadata only
  console.log(`Token prefix: ${installationToken.slice(0, 8)}...`);
  console.log(`Expires at  : ${tokenData.expires_at}`);
  console.log(`Permissions : ${JSON.stringify(tokenData.permissions)}\n`);

  // 3. Use Installation Access Token to post a comment as <app-slug>[bot],
  //    and ALWAYS revoke it in `finally` so it does not linger for the full hour.
  try {
    console.log(`=== 3. Creating test comment on ${repo}#${issueNumber} ===`);
    const commentText =
      `Hello from \`scripts/mint-token.js\`! Authenticated via RS256 App JWT -> Installation Access Token at ${new Date().toISOString()}.`;
    const comment = await createIssueComment(installationToken, repo, issueNumber, commentText);
    console.log(`Comment author: ${comment.user?.login} (type: ${comment.user?.type})`);
    console.log(`Comment URL   : ${comment.html_url}\n`);
  } finally {
    console.log('=== 4. Revoking installation token via DELETE /installation/token ===');
    await revokeInstallationToken(installationToken);
    console.log('Token revoked (HTTP 204 No Content).');
  }
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exitCode = 1;
});
