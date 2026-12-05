// Shared Schematics (Rush Beta): one player shares the schematic they have placed
// and other Rush Beta players join it with a short code, so everyone sees the same
// ghost build in the same spot. The owner's placement and file changes are synced;
// members only read. Every route needs an active Beta key (activeBetaKey).
import {activeBetaKey} from './beta.mjs';

export const MAX_FILE_BYTES = 1536 * 1024;    // D1 rows top out at 2 MB.
export const MAX_SHARES_PER_KEY = 3;          // per player on a key: the oldest goes when a fourth is shared
export const MAX_SHARES_PER_KEY_TOTAL = 10;   // all players on one key together
export const SHARE_IDLE_MS = 7 * 86400000;    // shares untouched this long are deleted
export const MEMBER_ONLINE_MS = 60000;        // members seen this recently are listed
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I
const EXTENSIONS = new Set(['mcstructure', 'litematic', 'schem', 'schematic', 'txt', 'mcfunction']);

const json = (value, status = 200) => Response.json(value, {status, headers: {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}});

export const normalizeCode = value => typeof value === 'string' ? value.toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
export const validCode = code => code.length === 6 && [...code].every(c => CODE_ALPHABET.includes(c));
export const displayCode = code => `${code.slice(0, 3)}-${code.slice(3)}`;
export function newCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

const text = (value, max) => typeof value === 'string' && value.length <= max ? value.replace(/[\u0000-\u001f]/g, '') : null;
const int = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
export function cleanPlacement(p) {
  if (!p || typeof p !== 'object') return null;
  if (!int(p.x, -30000000, 30000000) || !int(p.y, -2048, 2048) || !int(p.z, -30000000, 30000000) || !int(p.rotation, 0, 3)) return null;
  return {x: p.x, y: p.y, z: p.z, rotation: p.rotation, mirrorX: p.mirrorX === true, mirrorZ: p.mirrorZ === true};
}
function decodeFile(base64) {
  if (typeof base64 !== 'string' || !base64.length || base64.length > Math.ceil(MAX_FILE_BYTES / 3) * 4 + 4) return null;
  try {
    const raw = atob(base64);
    if (!raw.length || raw.length > MAX_FILE_BYTES) return null;
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; ++i) bytes[i] = raw.charCodeAt(i);
    return bytes;
  } catch { return null; }
}
async function readJson(request, limit) {
  if (Number(request.headers.get('Content-Length')) > limit) return {error: json({error: 'Schematic too large to share (1.5 MB at most)'}, 413)};
  const raw = await request.text();
  if (raw.length > limit) return {error: json({error: 'Schematic too large to share (1.5 MB at most)'}, 413)};
  try { return {data: JSON.parse(raw)}; } catch { return {error: json({error: 'Invalid JSON'}, 400)}; }
}

// The owner is the player who shared it, not the whole key: alts and friends on the
// same Beta key are members (they cannot move it, and leaving never closes it).
const isOwner = (row, account, player) => row.owner_key === account.id && typeof player === 'string' && player === row.owner_name;
function state(row, members, account, owner) {
  return {
    code: displayCode(row.code), name: row.name, ext: row.file_ext, owner: row.owner_name,
    you_own: owner, rev: row.rev, file_rev: row.file_rev,
    placement: JSON.parse(row.placement), world: row.world, updated_at: row.updated_at,
    members: members.map(m => ({player: m.player, owner: m.key_id === row.owner_key && m.player === row.owner_name,
      seen_seconds_ago: Math.floor((Date.now() - m.seen_at) / 1000)})),
  };
}
async function members(db, code) {
  const {results} = await db.prepare('SELECT key_id,player,seen_at FROM shared_schematic_members WHERE code=? AND seen_at>? ORDER BY seen_at DESC LIMIT 50')
    .bind(code, Date.now() - MEMBER_ONLINE_MS).all();
  return results || [];
}
const SELECT_SHARE = 'SELECT code,owner_key,owner_name,name,file_ext,file_rev,placement,world,rev,updated_at FROM shared_schematics WHERE code=?';

export async function sharedSchematicRoutes(request, env) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/schem/')) return null;
  if (url.protocol !== 'https:') return json({error: 'HTTPS required'}, 400);
  if (!env.BETA_DB) return json({error: 'Beta storage not configured'}, 503);
  const db = env.BETA_DB;
  try {
    const account = await activeBetaKey(request, env);
    if (!account) return json({error: 'Shared schematics need an active Rush Beta key'}, 401);
    const now = Date.now();
    const parts = url.pathname.split('/').filter(Boolean); // ['schem', ...]

    if (parts.length === 2 && parts[1] === 'share' && request.method === 'POST') {
      const {data, error} = await readJson(request, Math.ceil(MAX_FILE_BYTES / 3) * 4 + 8192);
      if (error) return error;
      const name = text(data.name, 96), player = text(data.player, 48) || account.username, world = text(data.world ?? '', 160);
      const ext = typeof data.ext === 'string' ? data.ext.toLowerCase() : '';
      const placement = cleanPlacement(data.placement), file = decodeFile(data.file);
      if (!name || !EXTENSIONS.has(ext) || !placement || world === null) return json({error: 'Name, file type, placement and world are required'}, 400);
      if (!file) return json({error: 'Schematic too large to share (1.5 MB at most) or unreadable'}, 413);
      // Lazy cleanup: idle shares, then this key's oldest beyond the limit.
      await db.prepare('DELETE FROM shared_schematic_members WHERE code IN (SELECT code FROM shared_schematics WHERE updated_at<?)').bind(now - SHARE_IDLE_MS).run();
      await db.prepare('DELETE FROM shared_schematics WHERE updated_at<?').bind(now - SHARE_IDLE_MS).run();
      const {results: own} = await db.prepare('SELECT code FROM shared_schematics WHERE owner_key=? AND owner_name=? ORDER BY updated_at DESC').bind(account.id, player).all();
      const {results: all} = await db.prepare('SELECT code FROM shared_schematics WHERE owner_key=? ORDER BY updated_at DESC').bind(account.id).all();
      const drop = new Set([...(own || []).slice(MAX_SHARES_PER_KEY - 1), ...(all || []).slice(MAX_SHARES_PER_KEY_TOTAL - 1)].map(r => r.code));
      for (const old of [...drop].map(code => ({code}))) {
        await db.batch([db.prepare('DELETE FROM shared_schematic_members WHERE code=?').bind(old.code),
          db.prepare('DELETE FROM shared_schematics WHERE code=?').bind(old.code)]);
      }
      let code = '';
      for (let attempt = 0; attempt < 5 && !code; ++attempt) {
        const candidate = newCode();
        if (!await db.prepare('SELECT 1 AS taken FROM shared_schematics WHERE code=?').bind(candidate).first()) code = candidate;
      }
      if (!code) return json({error: 'Could not make a share code, try again'}, 503);
      await db.batch([
        db.prepare(`INSERT INTO shared_schematics(code,owner_key,owner_name,name,file_ext,file,file_rev,placement,world,rev,created_at,updated_at)
          VALUES(?,?,?,?,?,?,1,?,?,1,?,?)`).bind(code, account.id, player, name, ext, file, JSON.stringify(placement), world, now, now),
        db.prepare('INSERT OR REPLACE INTO shared_schematic_members(code,key_id,player,seen_at) VALUES(?,?,?,?)').bind(code, account.id, player, now),
      ]);
      const row = await db.prepare(SELECT_SHARE).bind(code).first();
      return json(state(row, await members(db, code), account, true), 201);
    }

    const code = normalizeCode(parts[1] || '');
    if (parts.length < 2 || parts.length > 3 || !validCode(code)) return json({error: 'Unknown share code'}, 404);
    const action = parts[2] || '';
    const row = await db.prepare(SELECT_SHARE).bind(code).first();
    if (!row) return json({error: 'That share code does not exist or was closed'}, 404);
    // Sync and leave name the player; the owner is that player on the owner's key.
    let body = {};
    if ((action === 'sync' || action === 'leave') && request.method === 'POST') {
      const {data, error} = await readJson(request, Math.ceil(MAX_FILE_BYTES / 3) * 4 + 8192);
      if (error) return error;
      body = data && typeof data === 'object' ? data : {};
    }
    const owner = isOwner(row, account, typeof body.player === 'string' ? body.player : undefined);

    if (action === 'file' && request.method === 'GET') {
      const file = await db.prepare('SELECT file FROM shared_schematics WHERE code=?').bind(code).first();
      const bytes = file?.file instanceof ArrayBuffer ? new Uint8Array(file.file) : Array.isArray(file?.file) ? Uint8Array.from(file.file) : file?.file;
      return new Response(bytes, {headers: {'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'X-File-Rev': String(row.file_rev)}});
    }
    if (action === 'sync' && request.method === 'POST') {
      // Heartbeat for everyone; the owner may also send a new placement and/or file.
      const data = body;
      const player = text(data.player, 48) || account.username;
      const updates = [];
      if (owner) {
        const placement = data.placement === undefined ? undefined : cleanPlacement(data.placement);
        if (placement === null) return json({error: 'Invalid placement'}, 400);
        if (placement && JSON.stringify(placement) !== row.placement)
          updates.push(db.prepare('UPDATE shared_schematics SET placement=?,rev=rev+1,updated_at=? WHERE code=?').bind(JSON.stringify(placement), now, code));
        if (data.file !== undefined) {
          const file = decodeFile(data.file), ext = typeof data.ext === 'string' ? data.ext.toLowerCase() : '', name = text(data.name, 96);
          if (!file) return json({error: 'Schematic too large to share (1.5 MB at most) or unreadable'}, 413);
          if (!EXTENSIONS.has(ext) || !name) return json({error: 'File type and name are required'}, 400);
          updates.push(db.prepare('UPDATE shared_schematics SET file=?,file_ext=?,name=?,file_rev=file_rev+1,rev=rev+1,updated_at=? WHERE code=?').bind(file, ext, name, now, code));
        }
        if (typeof data.world === 'string' && data.world.length <= 160 && data.world && data.world !== row.world)
          updates.push(db.prepare('UPDATE shared_schematics SET world=?,rev=rev+1,updated_at=? WHERE code=?').bind(data.world, now, code));
        if (!updates.length) updates.push(db.prepare('UPDATE shared_schematics SET updated_at=? WHERE code=?').bind(now, code));
      } else if (data.placement !== undefined || data.file !== undefined) {
        return json({error: 'Only the player who shared it can move or change this schematic'}, 403);
      }
      updates.push(db.prepare('INSERT OR REPLACE INTO shared_schematic_members(code,key_id,player,seen_at) VALUES(?,?,?,?)').bind(code, account.id, player, now));
      await db.batch(updates);
      const fresh = await db.prepare(SELECT_SHARE).bind(code).first();
      return json(state(fresh, await members(db, code), account, owner));
    }
    if (action === 'leave' && request.method === 'POST') {
      if (owner) {
        await db.batch([db.prepare('DELETE FROM shared_schematic_members WHERE code=?').bind(code),
          db.prepare('DELETE FROM shared_schematics WHERE code=?').bind(code)]);
        return json({ok: true, closed: true});
      }
      await db.prepare('DELETE FROM shared_schematic_members WHERE code=? AND key_id=?').bind(code, account.id).run();
      return json({ok: true, closed: false});
    }
    return json({error: 'Unknown endpoint or method'}, 404);
  } catch { return json({error: 'Shared schematic request failed'}, 503); }
}
