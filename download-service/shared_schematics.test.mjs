import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {sharedSchematicRoutes, normalizeCode, validCode, cleanPlacement, MAX_FILE_BYTES} from './shared_schematics.mjs';

const hash = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))), b => b.toString(16).padStart(2, '0')).join('');

// D1 shim over node:sqlite running the real schema.
function d1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const statement = (sql, args = []) => ({
    bind: (...values) => statement(sql, values.map(v => v instanceof Uint8Array ? Buffer.from(v) : v)),
    async first() { const row = sqlite.prepare(sql).get(...args); return row ? {...row} : null; },
    async all() { return {results: sqlite.prepare(sql).all(...args).map(r => ({...r}))}; },
    async run() { const r = sqlite.prepare(sql).run(...args); return {success: true, meta: {changes: r.changes}}; },
  });
  return {sqlite, prepare: sql => statement(sql), async batch(list) { const out = []; for (const s of list) out.push(await s.run()); return out; }};
}

async function fixture() {
  const db = d1();
  const now = Date.now();
  for (const [name, key, device] of [['alice', 'a'.repeat(64), '1'.repeat(64)], ['bob', 'b'.repeat(64), '2'.repeat(64)]]) {
    db.sqlite.prepare('INSERT INTO beta_accounts(username,created_at) VALUES(?,?)').run(name, now);
    db.sqlite.prepare('INSERT INTO beta_keys(id,key_hash,username,created_at,expires_at) VALUES(?,?,?,?,?)').run(name + '-id', await hash(key), name, now, now + 86400000);
    db.sqlite.prepare('INSERT INTO beta_devices(key_id,device_hash,bound_at) VALUES(?,?,?)').run(name + '-id', device, now);
  }
  const env = {BETA_DB: db};
  const as = who => (path, method = 'GET', body) => sharedSchematicRoutes(new Request('https://example.test' + path, {method,
    headers: {Authorization: `Bearer ${who === 'alice' ? 'a'.repeat(64) : 'b'.repeat(64)}`, 'X-Device-Hash': (who === 'alice' ? '1' : '2').repeat(64)},
    body: body ? JSON.stringify(body) : undefined}), env);
  return {db, env, alice: as('alice'), bob: as('bob')};
}
const file = Buffer.from('fake schematic bytes').toString('base64');
const placement = {x: 10, y: 64, z: -5, rotation: 1, mirrorX: false, mirrorZ: true};

test('codes normalize and validate', () => {
  assert.equal(normalizeCode('abc-def'), 'ABCDEF');
  assert.ok(validCode('ABCDEF'));
  assert.ok(!validCode('ABCDE0'), '0 is not in the alphabet');
  assert.equal(cleanPlacement({...placement, rotation: 4}), null);
});

test('other routes are left alone and keys are required', async () => {
  const {env} = await fixture();
  assert.equal(await sharedSchematicRoutes(new Request('https://example.test/beta/status'), env), null);
  assert.equal((await sharedSchematicRoutes(new Request('https://example.test/schem/share', {method: 'POST', body: '{}'}), env)).status, 401);
});

test('share, join, move, download and close', async () => {
  const {alice, bob} = await fixture();
  const shared = await alice('/schem/share', 'POST', {name: 'Base', ext: 'mcstructure', file, placement, world: 'play.example.net:19132', player: 'Alice'});
  assert.equal(shared.status, 201);
  const created = await shared.json();
  assert.match(created.code, /^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
  assert.equal(created.you_own, true);
  assert.deepEqual(created.placement, placement);

  const joined = await (await bob(`/schem/${created.code.toLowerCase()}/sync`, 'POST', {player: 'Bob'})).json();
  assert.equal(joined.you_own, false);
  assert.equal(joined.owner, 'Alice');
  assert.deepEqual(joined.members.map(m => m.player).sort(), ['Alice', 'Bob']);

  const download = await bob(`/schem/${created.code}/file`);
  assert.equal(Buffer.from(await download.arrayBuffer()).toString(), 'fake schematic bytes');

  assert.equal((await bob(`/schem/${created.code}/sync`, 'POST', {player: 'Bob', placement})).status, 403, 'members cannot move it');
  const moved = await (await alice(`/schem/${created.code}/sync`, 'POST', {player: 'Alice', placement: {...placement, x: 99}})).json();
  assert.equal(moved.rev, created.rev + 1);
  const seen = await (await bob(`/schem/${created.code}/sync`, 'POST', {player: 'Bob'})).json();
  assert.equal(seen.placement.x, 99);
  assert.equal(seen.file_rev, 1);

  const swapped = await (await alice(`/schem/${created.code}/sync`, 'POST', {player: 'Alice', file: Buffer.from('v2').toString('base64'), ext: 'litematic', name: 'Base 2'})).json();
  assert.equal(swapped.file_rev, 2);
  assert.equal(swapped.ext, 'litematic');

  assert.deepEqual(await (await bob(`/schem/${created.code}/leave`, 'POST', {})).json(), {ok: true, closed: false});
  // Leaving without naming the owner (an old client, or an alt on the same key) never closes it.
  assert.deepEqual(await (await alice(`/schem/${created.code}/leave`, 'POST', {})).json(), {ok: true, closed: false});
  assert.deepEqual(await (await alice(`/schem/${created.code}/leave`, 'POST', {player: 'Alice'})).json(), {ok: true, closed: true});
  assert.equal((await bob(`/schem/${created.code}/sync`, 'POST', {player: 'Bob'})).status, 404);
});

test('oversized files and bad input are refused', async () => {
  const {alice} = await fixture();
  const big = Buffer.alloc(MAX_FILE_BYTES + 1).toString('base64');
  assert.equal((await alice('/schem/share', 'POST', {name: 'Big', ext: 'schem', file: big, placement, world: ''})).status, 413);
  assert.equal((await alice('/schem/share', 'POST', {name: 'x', ext: 'exe', file, placement, world: ''})).status, 400);
  assert.equal((await alice('/schem/ZZZZZZ/sync', 'POST', {})).status, 404);
});

test('an alt on the same key is a member, not the owner', async () => {
  const {alice} = await fixture();
  const created = await (await alice('/schem/share', 'POST', {name: 'Base', ext: 'schem', file, placement, world: '', player: 'Alice'})).json();
  const alt = await (await alice(`/schem/${created.code}/sync`, 'POST', {player: 'AliceAlt'})).json();
  assert.equal(alt.you_own, false);
  assert.equal((await alice(`/schem/${created.code}/sync`, 'POST', {player: 'AliceAlt', placement: {...placement, x: 1}})).status, 403);
  assert.deepEqual(await (await alice(`/schem/${created.code}/leave`, 'POST', {player: 'AliceAlt'})).json(), {ok: true, closed: false});
  const still = await (await alice(`/schem/${created.code}/sync`, 'POST', {player: 'Alice'})).json();
  assert.equal(still.you_own, true);
  // The alt sharing its own schematics never pushes out the main account's share.
  for (let i = 0; i < 4; ++i)
    assert.equal((await alice('/schem/share', 'POST', {name: 'Alt' + i, ext: 'schem', file, placement, world: '', player: 'AliceAlt'})).status, 201);
  assert.equal((await alice(`/schem/${created.code}/sync`, 'POST', {player: 'Alice'})).status, 200);
});

test('a key keeps at most three shares', async () => {
  const {alice, db} = await fixture();
  for (let i = 0; i < 5; ++i)
    assert.equal((await alice('/schem/share', 'POST', {name: 'S' + i, ext: 'schem', file, placement, world: ''})).status, 201);
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM shared_schematics').get().n, 3);
});
