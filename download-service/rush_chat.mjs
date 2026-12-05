// Rush Chat: a chat between Rush players (Alpha and Beta) that works across every
// server and world, separate from the game's own chat. Clients send lines and poll
// for new ones by id. Beta clients use their key (activeBetaKey) and pick their own
// name. Alpha clients send no key: they are "Rush User#123", where the client picks
// the three digits and a random session id each time Rush loads. For them only
// hashes are stored: the session id (to mark their own lines) and the IP (rate limit).
import {activeBetaKey} from './beta.mjs';

export const MAX_TEXT = 256;                 // characters per message, after cleaning
export const MAX_NAME = 32;                  // display name characters
export const KEEP_MS = 24 * 3600000;         // messages older than this are deleted
export const KEEP_PER_CHANNEL = 300;         // and only the newest this many per channel
export const POLL_LIMIT = 50;                // messages returned per poll at most
export const HISTORY = 20;                   // a first poll (no since) returns this many
export const RATE_WINDOW_MS = 10000;         // a key may send RATE_BURST lines per 10 s
export const RATE_BURST = 5;
export const RATE_MINUTE = 20;               // and RATE_MINUTE per minute
export const DEFAULT_CHANNEL = 'global';
export const GUEST_PREFIX = 'Rush User#';

const sha = async text => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), b => b.toString(16).padStart(2, '0')).join('');
// Who is calling: a Beta key, or an Alpha guest identified only by its per-load session.
// null: a key was sent and rejected (or a guest without a valid session).
export async function chatCaller(request, env) {
  if (request.headers.get('Authorization')) {
    const account = await activeBetaKey(request, env);
    return account ? {id: account.id, rateKey: account.id, username: account.username, guest: false} : null;
  }
  const session = request.headers.get('X-Rush-Session') || '';
  if (!/^[a-f0-9]{32}$/.test(session)) return null;
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  return {id: 'guest:' + (await sha('rush-chat-session:' + session)).slice(0, 24),
    rateKey: 'ip:' + (await sha('rush-chat-ip:' + ip)).slice(0, 24), guest: true};
}
export const guestName = tag => GUEST_PREFIX + (typeof tag === 'string' && /^\d{3}$/.test(tag) ? tag : String(Math.floor(Math.random() * 1000)).padStart(3, '0'));
// Beta names may not pose as guests.
const posesAsGuest = name => /^rush\s*user(?![a-z])/i.test(name);

const json = (value, status = 200) => Response.json(value, {status, headers: {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}});

// Control characters, Minecraft § colour/format codes (§ and the code after it),
// any stray §, and invisible direction/zero-width characters are removed;
// whitespace runs become one space.
export function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  let text = value.normalize('NFC')
    .replace(/§./gsu, '')
    .replace(/§/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/[​-‏‪-‮⁠-⁩﻿￹-￻]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = [...text];
  if (chars.length > max) text = chars.slice(0, max).join('').trimEnd();
  return text;
}
export function cleanChannel(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_CHANNEL;
  if (typeof value !== 'string') return null;
  const channel = value.trim().toLowerCase().replace(/^#/, '');
  return /^[a-z0-9_-]{1,24}$/.test(channel) ? channel : null;
}

async function readJson(request) {
  const limit = 4096;
  if (Number(request.headers.get('Content-Length')) > limit) return {error: json({error: 'Message too long'}, 413)};
  const raw = await request.text();
  if (raw.length > limit) return {error: json({error: 'Message too long'}, 413)};
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') throw new Error();
    return {data};
  } catch { return {error: json({error: 'Invalid JSON'}, 400)}; }
}

const message = (row, account) => ({id: row.id, channel: row.channel, name: row.name, text: row.text, at: row.created_at, you: row.key_id === account.id});

export async function rushChatRoutes(request, env) {
  const url = new URL(request.url);
  if (url.pathname !== '/chat' && !url.pathname.startsWith('/chat/')) return null;
  if (url.protocol !== 'https:') return json({error: 'HTTPS required'}, 400);
  if (!env.BETA_DB) return json({error: 'Beta storage not configured'}, 503);
  const db = env.BETA_DB;
  try {
    const account = await chatCaller(request, env);
    if (!account) return json({error: request.headers.get('Authorization') ? 'Rush Beta key rejected' : 'Rush Chat session missing'}, 401);
    const now = Date.now();

    if (url.pathname === '/chat/send' && request.method === 'POST') {
      const {data, error} = await readJson(request);
      if (error) return error;
      const channel = cleanChannel(data.channel);
      if (!channel) return json({error: 'Channel names are 1-24 letters, digits, - or _'}, 400);
      const text = cleanText(data.text, MAX_TEXT);
      if (!text) return json({error: 'Empty message'}, 400);
      let name;
      if (account.guest) name = guestName(data.tag);
      else {
        name = cleanText(data.name, MAX_NAME);
        if (!name || posesAsGuest(name)) name = cleanText(account.username, MAX_NAME) || 'Rush Beta';
      }
      const recent = await db.prepare('SELECT COUNT(*) AS n, SUM(CASE WHEN created_at>? THEN 1 ELSE 0 END) AS burst FROM rush_chat_messages WHERE rate_key=? AND created_at>?')
        .bind(now - RATE_WINDOW_MS, account.rateKey, now - 60000).first();
      if ((recent?.burst || 0) >= RATE_BURST || (recent?.n || 0) >= RATE_MINUTE)
        return json({error: 'You are sending messages too fast; wait a few seconds', retry_after_seconds: 10}, 429);
      const row = await db.prepare('INSERT INTO rush_chat_messages(channel,key_id,rate_key,name,text,created_at) VALUES(?,?,?,?,?,?) RETURNING id,channel,key_id,name,text,created_at')
        .bind(channel, account.id, account.rateKey, name, text, now).first();
      // Lazy cleanup: old messages, then everything past the newest KEEP_PER_CHANNEL of this channel.
      await db.batch([
        db.prepare('DELETE FROM rush_chat_messages WHERE created_at<?').bind(now - KEEP_MS),
        db.prepare('DELETE FROM rush_chat_messages WHERE channel=? AND id<=(SELECT id FROM rush_chat_messages WHERE channel=? ORDER BY id DESC LIMIT 1 OFFSET ?)')
          .bind(channel, channel, KEEP_PER_CHANNEL),
      ]);
      return json(message(row, account), 201);
    }

    if (url.pathname === '/chat/poll' && request.method === 'GET') {
      const channel = cleanChannel(url.searchParams.get('channel'));
      if (!channel) return json({error: 'Channel names are 1-24 letters, digits, - or _'}, 400);
      const sinceText = url.searchParams.get('since');
      const since = sinceText === null || sinceText === '' ? null : Number(sinceText);
      if (since !== null && (!Number.isSafeInteger(since) || since < 0)) return json({error: 'Invalid since'}, 400);
      let rows;
      if (since === null) {
        // First poll: the latest few, oldest first.
        const {results} = await db.prepare('SELECT id,channel,key_id,name,text,created_at FROM rush_chat_messages WHERE channel=? AND created_at>=? ORDER BY id DESC LIMIT ?')
          .bind(channel, now - KEEP_MS, HISTORY).all();
        rows = (results || []).reverse();
      } else {
        const {results} = await db.prepare('SELECT id,channel,key_id,name,text,created_at FROM rush_chat_messages WHERE channel=? AND id>? AND created_at>=? ORDER BY id ASC LIMIT ?')
          .bind(channel, since, now - KEEP_MS, POLL_LIMIT).all();
        rows = results || [];
      }
      const top = await db.prepare('SELECT MAX(id) AS id FROM rush_chat_messages WHERE channel=?').bind(channel).first();
      // `latest` is the id to poll from next; with more waiting it is the last one returned.
      const more = since !== null && rows.length === POLL_LIMIT;
      const latest = more ? rows[rows.length - 1].id : Math.max(top?.id || 0, since || 0);
      return json({channel, latest, more, messages: rows.map(row => message(row, account))});
    }
    return json({error: 'Unknown endpoint or method'}, 404);
  } catch { return json({error: 'Rush Chat request failed'}, 503); }
}
