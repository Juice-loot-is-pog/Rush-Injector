import {test} from 'node:test';
import assert from 'node:assert/strict';
import {betaRoutes} from './beta.mjs';
import {GRANT_TTL_SECONDS} from './grant_signing.mjs';

const pair = await crypto.subtle.generateKey({name: 'ECDSA', namedCurve: 'P-256'}, true, ['sign', 'verify']);
const jwk = JSON.stringify(await crypto.subtle.exportKey('jwk', pair.privateKey));
const modernPair = await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
const modernJwk = JSON.stringify(await crypto.subtle.exportKey('jwk',modernPair.privateKey));
const device = 'b'.repeat(64);
const nonce = '0123456789abcdef0123456789abcdef';
const account = {id: '11111111-1111-1111-1111-111111111111', username: 'tester', expires_at: Date.now() + 3600000};

function env(extra = {}) {
  const db = {prepare() { return {bind() { return this; }, async first() { return account; }, async run() { return {success: true}; }}; }};
  return {BETA_DB: db, ...extra};
}
const req = (path, method, headers = {}) => new Request('https://example.test' + path, {method,
  headers: {Authorization: 'Bearer ' + 'a'.repeat(64), 'X-Device-Hash': device, 'X-Beta-Username': 'tester', ...headers}});
// Same decoding the client does: base64 with URL-safe characters accepted, padding ignored.
const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));

for (const [path, method] of [['/beta/status', 'GET'], ['/beta/login', 'POST']]) {
  test(`${path} adds a grant the client's public key verifies, bound to device and nonce`, async () => {
    const res = await betaRoutes(req(path, method, {'X-Nonce': nonce}), env({SIGNING_KEY_JWK: jwk}));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'active');
    assert.equal(body.kid, 0);
    const grant = unb64(body.grant), sig = unb64(body.sig);
    assert.equal(sig.length, 64);
    assert.ok(await crypto.subtle.verify({name: 'ECDSA', hash: 'SHA-256'}, pair.publicKey, sig, grant));
    const payload = JSON.parse(new TextDecoder().decode(grant));
    assert.equal(payload.device, device);
    assert.equal(payload.nonce, nonce);
    assert.equal(payload.u, 'tester');
    const now = Math.floor(Date.now() / 1000);
    assert.ok(payload.exp > now && payload.exp <= now + GRANT_TTL_SECONDS);
  });
}

test('no grant without a nonce (older clients, injector)', async () => {
  const body = await (await betaRoutes(req('/beta/status', 'GET'), env({SIGNING_KEY_JWK: jwk}))).json();
  assert.equal(body.status, 'active');
  assert.equal(body.grant, undefined);
});

test('no grant when the signing secret is not set', async () => {
  const body = await (await betaRoutes(req('/beta/status', 'GET', {'X-Nonce': nonce}), env())).json();
  assert.equal(body.status, 'active');
  assert.equal(body.grant, undefined);
});

test('a broken signing secret falls back to the unsigned body instead of failing', async () => {
  const res = await betaRoutes(req('/beta/status', 'GET', {'X-Nonce': nonce}), env({SIGNING_KEY_JWK: 'not json'}));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'active');
  assert.equal(body.grant, undefined);
});

for (const [path,method] of [['/beta/status','GET'],['/beta/login','POST']]) {
  test(`${path} modern clients use only the new key without changing legacy clients`,async()=>{
    const settings=env({SIGNING_KEY_JWK:jwk,SIGNING_KEY_V2_JWK:modernJwk});
    const body=await (await betaRoutes(req(path,method,{'X-Nonce':nonce,'X-Rush-Grant':'2'}),settings)).json();
    assert.equal(body.kid,1);
    assert.ok(await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},modernPair.publicKey,unb64(body.sig),unb64(body.grant)));
    assert.equal(await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},pair.publicKey,unb64(body.sig),unb64(body.grant)),false);
    const legacy=await (await betaRoutes(req(path,method,{'X-Nonce':nonce}),settings)).json();
    assert.equal(legacy.kid,0);
    assert.ok(await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},pair.publicKey,unb64(legacy.sig),unb64(legacy.grant)));
  });
}
test('missing or broken modern secret never downgrades to legacy signing',async()=>{
  for (const value of [undefined,'broken']) {
    const body=await (await betaRoutes(req('/beta/status','GET',{'X-Nonce':nonce,'X-Rush-Grant':'2'}),
      env({SIGNING_KEY_JWK:jwk,SIGNING_KEY_V2_JWK:value}))).json();
    assert.equal(body.grant,undefined);
    assert.equal(body.sig,undefined);
  }
});
