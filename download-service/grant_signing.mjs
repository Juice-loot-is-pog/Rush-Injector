// Signed, device-bound grants for the Rush Beta client (see Rush src/licensing/signed_grant.cpp).
//
// /beta/login and /beta/status add { grant, sig, kid } to their success body when the Worker
// secret SIGNING_KEY_JWK (ECDSA P-256 private JWK, kid 0) is set and the client sent an X-Nonce.
//   grant = base64url(JSON payload bytes), payload = { device, nonce, exp, u }
//   sig   = base64(raw r||s, 64 bytes) over the exact grant bytes, as WebCrypto returns it
// The client checks the signature against its embedded public key, then that device and nonce
// echo its own request and exp has not passed. Without the secret, or without a nonce (older
// clients, the injector), the body is returned unsigned, as before.

export const GRANT_TTL_SECONDS = 300;
const NONCE = /^[a-f0-9]{32}$/;

let cached = {jwk: null, key: null};
function signingKey(env) {
  if (cached.jwk !== env.SIGNING_KEY_JWK) {
    const jwk = JSON.parse(env.SIGNING_KEY_JWK);
    cached = {jwk: env.SIGNING_KEY_JWK,
      key: crypto.subtle.importKey('jwk', jwk, {name: 'ECDSA', namedCurve: 'P-256'}, false, ['sign'])};
  }
  return cached.key;
}

const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const b64url = bytes => b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function signGrant(env, payload, modern = false) {
  const selected = modern ? {SIGNING_KEY_JWK: env.SIGNING_KEY_V2_JWK} : env;
  const grantBytes = new TextEncoder().encode(JSON.stringify(payload));
  const sig = await crypto.subtle.sign({name: 'ECDSA', hash: 'SHA-256'}, await signingKey(selected), grantBytes);
  return {grant: b64url(grantBytes), sig: b64(sig), kid: modern ? 1 : 0};
}

// Returns body plus a grant for this request, or body unchanged when signing doesn't apply.
// A signing failure also returns the unsigned body: clients built without
// RUSH_REQUIRE_SIGNED_GRANT accept it, which beats locking everyone out on a bad secret.
export async function withGrant(request, env, body, username) {
  const nonce = request.headers.get('X-Nonce') || '';
  const device = request.headers.get('X-Device-Hash') || '';
  const modern = request.headers.get('X-Rush-Grant') === '2';
  if (!(modern ? env.SIGNING_KEY_V2_JWK : env.SIGNING_KEY_JWK) || !NONCE.test(nonce) || !device) return body;
  try {
    const exp = Math.floor(Date.now() / 1000) + GRANT_TTL_SECONDS;
    return {...body, ...await signGrant(env, {device, nonce, exp, u: username || ''}, modern)};
  } catch {
    return body;
  }
}
