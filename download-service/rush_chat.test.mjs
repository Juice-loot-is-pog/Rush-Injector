import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {rushChatRoutes, cleanText, cleanChannel, MAX_TEXT, KEEP_MS, KEEP_PER_CHANNEL, RATE_BURST, POLL_LIMIT, HISTORY} from './rush_chat.mjs';
import worker from './worker.mjs';

const hash = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))), b => b.toString(16).padStart(2, '0')).join('');

// D1 shim over node:sqlite running the real schema.
function d1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const statement = (sql, args = []) => ({
    bind: (...values) => statement(sql, values),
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
  const as = who => (path, method = 'GET', body) => rushChatRoutes(new Request('https://example.test' + path, {method,
    headers: {Authorization: `Bearer ${who === 'alice' ? 'a'.repeat(64) : 'b'.repeat(64)}`, 'X-Device-Hash': (who === 'alice' ? '1' : '2').repeat(64)},
    body: body ? JSON.stringify(body) : undefined}), env);
  return {db, env, alice: as('alice'), bob: as('bob')};
}
// Moves this key's messages back in time so the rate limit lets more through.
const age = (db, ms) => db.sqlite.prepare('UPDATE rush_chat_messages SET created_at=created_at-?').run(ms);

test('text and channel cleaning', () => {
  assert.equal(cleanText('  §chello§r  world§ ', 64), 'hello world');
  assert.equal(cleanText('a\u0000b\nc‮d​', 64), 'a b cd');
  assert.equal(cleanText('x'.repeat(MAX_TEXT + 50), MAX_TEXT).length, MAX_TEXT);
  assert.equal(cleanText('§k§l', 64), '');
  assert.equal(cleanText(42, 64), '');
  assert.equal(cleanChannel(undefined), 'global');
  assert.equal(cleanChannel('#Team_1'), 'team_1');
  assert.equal(cleanChannel('bad channel'), null);
  assert.equal(cleanChannel('x'.repeat(25)), null);
});

test('other routes are left alone and keys are required', async () => {
  const {env} = await fixture();
  assert.equal(await rushChatRoutes(new Request('https://example.test/beta/status'), env), null);
  assert.equal(await rushChatRoutes(new Request('https://example.test/chatter'), env), null);
  assert.equal((await rushChatRoutes(new Request('https://example.test/chat/poll'), env)).status, 401);
  assert.equal((await rushChatRoutes(new Request('https://example.test/chat/send', {method: 'POST', body: '{}'}), env)).status, 401);
  assert.equal((await rushChatRoutes(new Request('http://example.test/chat/poll'), env)).status, 400);
});

test('the worker routes /chat', async () => {
  const {env} = await fixture();
  const response = await worker.fetch(new Request('https://example.test/chat/poll', {headers: {Authorization: `Bearer ${'a'.repeat(64)}`, 'X-Device-Hash': '1'.repeat(64)}}), env);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).messages, []);
});

test('send, poll since and channels', async () => {
  const {alice, bob} = await fixture();
  const first = await (await bob('/chat/poll')).json();
  assert.deepEqual(first, {channel: 'global', latest: 0, more: false, messages: []});

  const sent = await alice('/chat/send', 'POST', {text: '§chi §lall', name: 'Alice§r'});
  assert.equal(sent.status, 201);
  const mine = await sent.json();
  assert.equal(mine.text, 'hi all');
  assert.equal(mine.name, 'Alice');
  assert.equal(mine.you, true);
  assert.equal(mine.channel, 'global');

  const seen = await (await bob('/chat/poll?since=0')).json();
  assert.equal(seen.messages.length, 1);
  assert.equal(seen.messages[0].you, false);
  assert.equal(seen.messages[0].name, 'Alice');
  assert.equal(seen.latest, mine.id);
  assert.deepEqual((await (await bob(`/chat/poll?since=${seen.latest}`)).json()).messages, []);

  // Channels are separate; the default name is the key's account name.
  const team = await (await bob('/chat/send', 'POST', {text: 'team only', channel: 'Team'})).json();
  assert.equal(team.name, 'bob');
  assert.equal(team.channel, 'team');
  assert.equal((await (await alice(`/chat/poll?since=${mine.id}`)).json()).messages.length, 0);
  const teamPoll = await (await alice('/chat/poll?channel=team')).json();
  assert.deepEqual(teamPoll.messages.map(m => m.text), ['team only']);

  assert.equal((await alice('/chat/send', 'POST', {text: '   '})).status, 400);
  assert.equal((await alice('/chat/send', 'POST', {text: 'x', channel: 'no spaces'})).status, 400);
  assert.equal((await alice('/chat/poll?since=-1')).status, 400);
  assert.equal((await alice('/chat/send', 'POST', {text: 'x'.repeat(5000)})).status, 413);
  assert.equal((await alice('/chat/send', 'GET')).status, 404);
});

test('sends are rate limited per key', async () => {
  const {db, alice, bob} = await fixture();
  for (let i = 0; i < RATE_BURST; ++i) assert.equal((await alice('/chat/send', 'POST', {text: `m${i}`})).status, 201);
  const limited = await alice('/chat/send', 'POST', {text: 'too fast'});
  assert.equal(limited.status, 429);
  assert.match((await limited.json()).error, /too fast/);
  assert.equal((await bob('/chat/send', 'POST', {text: 'bob is fine'})).status, 201, 'other keys are not limited');
  age(db, 11000);
  assert.equal((await alice('/chat/send', 'POST', {text: 'later'})).status, 201);
  // 20 per minute: 6 sent in the last minute; send up to the minute cap in aged bursts.
  for (let sent = 6; sent < 20; ) {
    for (let i = 0; i < RATE_BURST - 1 && sent < 20; ++i, ++sent) assert.equal((await alice('/chat/send', 'POST', {text: `n${sent}`})).status, 201);
    db.sqlite.prepare("UPDATE rush_chat_messages SET created_at=created_at-11000 WHERE key_id='alice-id' AND created_at>?").run(Date.now() - 11000);
  }
  assert.equal((await alice('/chat/send', 'POST', {text: 'minute cap'})).status, 429);
});

test('old messages and overflow are cleaned up, polls are paged', async () => {
  const {db, alice, bob} = await fixture();
  const insert = db.sqlite.prepare('INSERT INTO rush_chat_messages(channel,key_id,name,text,created_at) VALUES(?,?,?,?,?)');
  const now = Date.now();
  insert.run('global', 'bob-id', 'Bob', 'ancient', now - KEEP_MS - 1000);
  for (let i = 0; i < KEEP_PER_CHANNEL + 10; ++i) insert.run('global', 'bob-id', 'Bob', `old ${i}`, now - 120000);
  insert.run('other', 'bob-id', 'Bob', 'elsewhere', now - 120000);

  const history = await (await alice('/chat/poll')).json();
  assert.equal(history.messages.length, HISTORY);
  assert.equal(history.messages.at(-1).text, `old ${KEEP_PER_CHANNEL + 9}`, 'history is the newest, oldest first');

  const paged = await (await alice('/chat/poll?since=0')).json();
  assert.equal(paged.messages.length, POLL_LIMIT);
  assert.equal(paged.more, true);
  assert.equal(paged.latest, paged.messages.at(-1).id);
  assert.ok(!paged.messages.some(m => m.text === 'ancient'), 'expired messages are not returned');

  await alice('/chat/send', 'POST', {text: 'new'});
  const left = db.sqlite.prepare("SELECT COUNT(*) AS n FROM rush_chat_messages WHERE channel='global'").get().n;
  assert.equal(left, KEEP_PER_CHANNEL);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM rush_chat_messages WHERE text='ancient'").get().n, 0);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM rush_chat_messages WHERE channel='other'").get().n, 1, 'other channels keep theirs');
  assert.equal((await (await bob('/chat/poll?channel=other')).json()).messages[0].text, 'elsewhere');
});

test('Alpha guests chat without a key as Rush User#NNN, stored only as hashes', async () => {
  const {db, env, alice} = await fixture();
  const guest = (session, ip = '203.0.113.7') => (path, method = 'GET', body) => rushChatRoutes(new Request('https://example.test' + path, {method,
    headers: {'X-Rush-Session': session, 'CF-Connecting-IP': ip}, body: body ? JSON.stringify(body) : undefined}), env);
  const one = guest('1'.repeat(32)), two = guest('2'.repeat(32));

  assert.equal((await guest('short')('/chat/poll')).status, 401, 'a guest needs a session id');
  assert.equal((await rushChatRoutes(new Request('https://example.test/chat/poll', {headers: {Authorization: 'Bearer nope', 'X-Rush-Session': '1'.repeat(32)}}), env)).status, 401,
    'a rejected key does not fall back to guest');

  const sent = await (await one('/chat/send', 'POST', {text: 'hello from alpha', tag: '042', name: 'Notch'})).json();
  assert.equal(sent.name, 'Rush User#042', 'guests cannot pick a name');
  assert.equal(sent.you, true);
  const random = await (await two('/chat/send', 'POST', {text: 'no tag', tag: '12345'})).json();
  assert.match(random.name, /^Rush User#\d{3}$/);

  const seen = await (await alice('/chat/poll?since=0')).json();
  assert.deepEqual(seen.messages.map(m => [m.name, m.you]), [['Rush User#042', false], [random.name, false]]);
  assert.deepEqual((await (await one('/chat/poll?since=0')).json()).messages.map(m => m.you), [true, false], 'own lines by session');

  const stored = db.sqlite.prepare('SELECT key_id, rate_key FROM rush_chat_messages ORDER BY id').all();
  for (const row of stored) {
    assert.match(row.key_id, /^guest:[a-f0-9]{24}$/);
    assert.match(row.rate_key, /^ip:[a-f0-9]{24}$/);
    assert.ok(!row.key_id.includes('1111') && !row.rate_key.includes('203.0'), 'no raw session or IP');
  }
  // Same IP: the rate limit is shared, whatever the session.
  for (let i = 0; i < 3; ++i) assert.equal((await guest('3'.repeat(32))('/chat/send', 'POST', {text: `x${i}`, tag: '001'})).status, 201);
  assert.equal((await guest('4'.repeat(32))('/chat/send', 'POST', {text: 'blocked', tag: '002'})).status, 429);
  assert.equal((await guest('4'.repeat(32), '198.51.100.9')('/chat/send', 'POST', {text: 'other ip', tag: '002'})).status, 201);

  // Beta names cannot pose as guests.
  const posing = await (await alice('/chat/send', 'POST', {text: 'hi', name: 'Rush User#042'})).json();
  assert.equal(posing.name, 'alice');
  assert.equal((await (await alice('/chat/send', 'POST', {text: 'hi', name: 'RushUserFan'})).json()).name, 'RushUserFan');
});
