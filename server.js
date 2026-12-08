// LyricsFx relay server.
// No packages needed: only Node.js 18 or newer.
//
// What it does:
//   1. A player proves who they are with their real Minecraft account (Mojang "hasJoined" check).
//   2. The mod sends "what I wear" + "my friend list" every few seconds.
//   3. The mod asks "what do these players near me wear?" and gets the answer back.
//   4. Chats between friends (works across servers), friend requests, and coin gifts from the owner.
//   5. (v7) Global chat for every LyricsFx player, and group chats with friends.
//   7. (v9) Auras: the particle aura you wear is shared with other players.
//   9. (v11) Permissions: the owner can let players skip the case opening animation.
//   8. (v10) New ranks: trial, ultimate, elite, ruby, platinum, pro, player. Old ranks dev, tester, vip, youtuber, builder removed.
//   6. (v8) Keys: when KEY_SECRET is set on the server, only players with a key from the owner can use LyricsFx.
//  10. (v12) Discord keys: the Discord bot (bot.js, runs inside this server when DISCORD_TOKEN is set) gives keys
//      in a "Key" ticket. A key works for the accounts written in the ticket (1 main + up to 4 more = max 5).
//      The owner sees in game which accounts use a key (and who is online with it), and can turn it off or delete it.
//
// ---- KEYS (v8) ----
// A key looks like LYFX-ABCD-EFGH-JKLM-NPQR. The last 8 letters are a signature made with KEY_SECRET,
// so the server can check a key without a list (keys keep working even when Render forgets its files).
// Set KEY_SECRET on Render: Environment -> Add Environment Variable -> KEY_SECRET = a long random text (32+ letters).
// Never change it later: every key made with the old secret stops working.
// REQUIRE_KEY=0 turns the key check off without removing the secret.
// It never sees your Minecraft password or access token.
// Ranks, chats and coin gifts are saved in files next to this one (best effort: free hosts may wipe them on restart).

'use strict';
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path_ = require('path');

const PORT = process.env.PORT || 8080;
const DEV_MODE = process.env.DEV_MODE === '1'; // testing only: skips the Mojang check
const ONLINE_MS = 30 * 1000;                   // seen in the last 30 s = online
const FORGET_MS = 24 * 60 * 60 * 1000;         // forget players after 24 h
const SESSION_MS = 6 * 60 * 60 * 1000;         // login lasts 6 h
const MAX_BODY = 32 * 1024;
const MAX_FRIENDS = 200;
const MAX_QUERY = 100;

const CAPE_IDS = new Set([
  'kaorushka', 'shadow', 'animegirl', 'sadghost', 'winterwaves', 'snowman', 'hearts', 'icecrystal', 'sword', 'peppermint', 'duck', 'spider', 'goldbow', 'snowflakes', 'icybeach', 'pinkcandy', 'darkcrown', 'enderman', 'firedragon', 'trident',
  'blackhole', 'cherry', 'shadowveil', 'redzzz', 'darkring', 'pimystery', 'cloudwindow', 'doggo', 'omega', 'bluesky', 'smiley', 'galaxy', 'moonnight', 'whitefluff', 'nightstar',
]);
const PATTERNS = new Set(['SOLID', 'FADE', 'LINES', 'BARS', 'CHECK', 'DIAMOND']);
// hat ids look like s_top_hat or m_crown (the game itself checks that the hat really exists)
// the owner of the mod gets a tag everywhere (decided by the verified Minecraft name)
const OWNER_NAME = 'lyriiccs';
// ranks the owner can give (the owner rank itself is automatic and cannot be given)
const ROLE_IDS = new Set(['admin', 'mod', 'helper', 'trial', 'ultimate', 'elite', 'ruby', 'platinum', 'pro', 'player']);   // (v10) only the new rank prefixes
const MAX_ROLES = 500;
const ROLES_FILE = process.env.ROLES_FILE || path_.join(__dirname, 'roles.json');
const PERM_IDS = new Set(['skip']);   // (v11) things the owner can allow: skip = skip the case opening animation
const PERMS_FILE = process.env.PERMS_FILE || path_.join(__dirname, 'perms.json');
const WING_RE = /^[a-z]{1,20}$/;
const AURA_RE = /^[a-z_]{1,24}$/;   // flame_ring, soul_spiral, ... (v9)
const HAT_RE = /^[a-z]{1,3}_[a-z0-9_]{1,48}$/;      // s_top_hat, k_crown, l_oni_hat, sd_frog_a, ...
const BACK_RE = /^[a-z]{1,3}_[a-z0-9_]{1,48}$/;     // k_inferno_main, l_end_backpack, ...
const PETS = new Set(['none', 'partridge', 'ghast', 'creeper', 'cannon', 'fox', 'llama', 'slingshot', 'pillager', 'witch',
  'dragon_fire', 'dragon_ice', 'dragon_air', 'dragon_earth', 'dragon_darkness', 'dragon_galaxy', 'dragon_light', 'dragon_nature']);
const CHATS_FILE = process.env.CHATS_FILE || path_.join(__dirname, 'chats.json');
const GIFTS_FILE = process.env.GIFTS_FILE || path_.join(__dirname, 'gifts.json');
const STATS_FILE = process.env.STATS_FILE || path_.join(__dirname, 'stats.json');
const GROUPS_FILE = process.env.GROUPS_FILE || path_.join(__dirname, 'groups.json');
const GLOBAL_FILE = process.env.GLOBAL_FILE || path_.join(__dirname, 'global.json');
const KEEP_GLOBAL = 300;       // newest global chat messages kept
const KEYS_FILE = process.env.KEYS_FILE || path_.join(__dirname, 'keys.json');
const KEY_SECRET = String(process.env.KEY_SECRET || '');
const KEYS_ON = KEY_SECRET.length >= 16 && process.env.REQUIRE_KEY !== '0';
const KEY_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no I, O, 0, 1 (they look alike)
const MAX_KEYS = 20000;
const MAX_KEY_ACCOUNTS = 5;   // (v12) a Discord key works for at most 5 Minecraft accounts
const MAX_GROUPS = 5000;       // groups in total
const MAX_MY_GROUPS = 20;      // groups one player can be in
const MAX_MEMBERS = 20;        // people in one group (with the owner)
const STAFF = new Set(['owner', 'admin', 'mod']);   // may delete global chat messages
const MAX_STATS = 50000;
const KEEP_MESSAGES = 20000;   // newest chat messages kept in total
const MAX_TEXT = 256;
const VISIBILITY = new Set(['everyone', 'friends', 'nobody']);

const challenges = new Map(); // serverId -> expires
const sessions = new Map();   // token -> { uuid, name, expires, lastSync }
const players = new Map();    // uuid -> { name, lastSeen, share, visibility, look, friends:Set }
const loginsByIp = new Map(); // ip -> { count, reset }
const lookups = new Map();    // name(lowercase) -> { uuid, name, at }
const roles = new Map();      // uuid -> { role, name }   (given by the owner)
const stats = new Map();      // uuid -> { name, kills, seen }   (for the leaderboard; kept even when the player is forgotten)
let statsDirty = false;

const now = () => Date.now();
const isUuid = (s) => typeof s === 'string' && /^[0-9a-f]{32}$/.test(s);
const isName = (s) => typeof s === 'string' && /^[A-Za-z0-9_]{1,16}$/.test(s);
const int = (v, lo, hi, dflt) => (Number.isInteger(v) && v >= lo && v <= hi ? v : dflt);

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new HttpError(413, 'too_big')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (size === 0) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new HttpError(400, 'bad_json')); }
    });
    req.on('error', reject);
  });
}

class HttpError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function auth(req) {
  const h = req.headers['authorization'] || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  const s = sessions.get(token);
  if (!s || s.expires < now()) throw new HttpError(401, 'login_needed');
  if (KEYS_ON && !s.licensed) throw new HttpError(402, 'key_required');   // no key: nothing works
  return s;
}

// ---- cleaning what players send us (never trust the mod) ----
function cleanLook(look) {
  if (!look || typeof look !== 'object') return { cape: null, mask: 0, pet: 'none', petRight: true, hat: 'none', wing: 'none', back: 'none', aura: 'none' };
  let cape = null;
  const c = look.cape;
  if (c && typeof c === 'object') {
    if (c.kind === 'preset' && CAPE_IDS.has(c.id)) {
      cape = { kind: 'preset', id: c.id };
    } else if (c.kind === 'builder' && PATTERNS.has(c.pattern)) {
      cape = {
        kind: 'builder', pattern: c.pattern,
        main: int(c.main, 0, 0xFFFFFF, 0x1565C0), second: int(c.second, 0, 0xFFFFFF, 0x0D1B4A),
        trim: int(c.trim, 0, 0xFFFFFF, 0xFFFFFF), trimOn: c.trimOn === true,
      };
    }
  }
  return {
    cape,
    mask: int(look.mask, 0, 31, 0),
    pet: PETS.has(look.pet) ? look.pet : 'none',
    petRight: look.petRight !== false,
    hat: typeof look.hat === 'string' && HAT_RE.test(look.hat) ? look.hat : 'none',
    wing: typeof look.wing === 'string' && WING_RE.test(look.wing) ? look.wing : 'none',
    back: typeof look.back === 'string' && BACK_RE.test(look.back) ? look.back : 'none',
    aura: typeof look.aura === 'string' && AURA_RE.test(look.aura) ? look.aura : 'none',
  };
}

function cleanFriends(list) {
  const out = new Set();
  if (Array.isArray(list)) {
    for (const f of list) {
      if (isUuid(f)) out.add(f);
      if (out.size >= MAX_FRIENDS) break;
    }
  }
  return out;
}

// ---- ranks: saved in a file (best effort) and also backed up by the owner's mod ----
function loadRoles() {
  try {
    const j = JSON.parse(fs.readFileSync(ROLES_FILE, 'utf8'));
    for (const e of Array.isArray(j) ? j : []) {
      if (isUuid(e.uuid) && ROLE_IDS.has(e.role) && isName(e.name)) roles.set(e.uuid, { role: e.role, name: e.name });
    }
  } catch (e) { /* no file yet */ }
}
function saveRoles() {
  try {
    const list = [...roles].map(([uuid, v]) => ({ uuid, role: v.role, name: v.name }));
    fs.writeFileSync(ROLES_FILE, JSON.stringify(list));
  } catch (e) { /* read-only disk: fine, the owner's mod keeps a copy */ }
}
const isOwnerSession = (s) => !!s && s.verified !== false && typeof s.name === 'string' && s.name.toLowerCase() === OWNER_NAME;
function roleOf(uuid) {
  const g = roles.get(uuid);
  if (g) return g.role;
  const p = players.get(uuid);
  if (p && p.verified !== false && typeof p.name === 'string' && p.name.toLowerCase() === OWNER_NAME) return 'owner';
  return '';
}
function roleList() {
  return [...roles].map(([uuid, v]) => ({ uuid, name: v.name, role: v.role }));
}
if (process.env.NO_ROLES_FILE !== '1') loadRoles();

// ---- permissions (v11): given by the owner, saved in a file and backed up by the owner's mod ----
const perms = new Map();   // uuid -> { name, perms: Set }
function addPerms(uuid, name, list) {
  const ok = (Array.isArray(list) ? list : []).filter(p => PERM_IDS.has(p));
  if (!isUuid(uuid) || !isName(name) || !ok.length) return false;
  if (!perms.has(uuid) && perms.size >= MAX_ROLES) return false;
  const e = perms.get(uuid) || { name, perms: new Set() };
  let changed = !perms.has(uuid);
  for (const p of ok) if (!e.perms.has(p)) { e.perms.add(p); changed = true; }
  e.name = name;
  perms.set(uuid, e);
  return changed;
}
function loadPerms() {
  try {
    const j = JSON.parse(fs.readFileSync(PERMS_FILE, 'utf8'));
    for (const e of Array.isArray(j) ? j : []) if (e) addPerms(e.uuid, e.name, e.perms);
  } catch (e) { /* no file yet */ }
}
function savePerms() {
  try {
    fs.writeFileSync(PERMS_FILE, JSON.stringify(permList()));
  } catch (e) { /* read-only disk: fine, the owner's mod keeps a copy */ }
}
function permList() {
  return [...perms].map(([uuid, v]) => ({ uuid, name: v.name, perms: [...v.perms] }));
}
function permsOf(uuid) {
  if (roleOf(uuid) === 'owner') return [...PERM_IDS];   // the owner can do everything
  const e = perms.get(uuid);
  return e ? [...e.perms] : [];
}
if (process.env.NO_ROLES_FILE !== '1') loadPerms();

// ---- chats and coin gifts: saved in files (best effort) ----
let messages = [];   // { id, from, to, text, time }
let nextMsgId = 1;
const reads = new Map();    // "reader>friend" -> the friend's messages up to this id were read
const typing = new Map();   // "from|to" -> time
let gifts = new Map();      // uuid -> [{ from, amount, time }]
let chatsDirty = false, giftsDirty = false;
function loadChats() {
  try {
    const j = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf8'));
    if (Array.isArray(j.messages)) messages = j.messages.filter(m => m && isUuid(m.from) && (isUuid(m.to) || typeof m.group === 'string') && typeof m.text === 'string');
    nextMsgId = Math.max(Number(j.nextId) || 1, ...messages.map(m => m.id + 1), 1);
    for (const [k, v] of Object.entries(j.reads || {})) reads.set(k, Number(v) || 0);
  } catch (e) { /* no file yet */ }
  try {
    const g = JSON.parse(fs.readFileSync(GIFTS_FILE, 'utf8'));
    for (const [k, v] of Object.entries(g || {})) if (isUuid(k) && Array.isArray(v)) gifts.set(k, v);
  } catch (e) { /* no file yet */ }
}
if (process.env.NO_ROLES_FILE !== '1') loadChats();
function loadStats() {
  try {
    const j = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
    for (const [k, v] of Object.entries(j || {})) {
      if (isUuid(k) && v && isName(v.name) && Number.isInteger(v.kills)) stats.set(k, { name: v.name, kills: Math.max(0, v.kills), seen: Number(v.seen) || 0 });
    }
  } catch (e) { /* no file yet */ }
}
if (process.env.NO_ROLES_FILE !== '1') loadStats();

// ---- groups and the global chat (v7) ----
const groups = new Map();      // id -> { id, name, owner, members: Map(uuid -> name), created }
let nextGroupNo = 1;
let globalMsgs = [];           // { id, from, name, role, verified, text, time }
let nextGlobalId = 1;
const globalDeleted = [];      // ids deleted by staff (the newest 100)
let groupsDirty = false, globalDirty = false;
function loadGroupsAndGlobal() {
  try {
    const j = JSON.parse(fs.readFileSync(GROUPS_FILE, 'utf8'));
    for (const g of Array.isArray(j.groups) ? j.groups : []) {
      if (!g || typeof g.id !== 'string' || !isUuid(g.owner) || !g.members) continue;
      const members = new Map();
      for (const [u, n] of Object.entries(g.members)) if (isUuid(u)) members.set(u, isName(n) ? n : '?');
      if (members.size) groups.set(g.id, { id: g.id, name: cleanText(g.name).slice(0, 24) || 'Group', owner: g.owner, members, created: Number(g.created) || 0 });
    }
    nextGroupNo = Math.max(Number(j.next) || 1, 1);
  } catch (e) { /* no file yet */ }
  try {
    const j = JSON.parse(fs.readFileSync(GLOBAL_FILE, 'utf8'));
    if (Array.isArray(j.messages)) globalMsgs = j.messages.filter(m => m && isUuid(m.from) && typeof m.text === 'string').slice(-KEEP_GLOBAL);
    nextGlobalId = Math.max(Number(j.nextId) || 1, ...globalMsgs.map(m => m.id + 1), 1);
  } catch (e) { /* no file yet */ }
}
setInterval(() => {
  try {
    if (groupsDirty) {
      groupsDirty = false;
      const list = [...groups.values()].map(g => ({ id: g.id, name: g.name, owner: g.owner, created: g.created, members: Object.fromEntries(g.members) }));
      fs.writeFileSync(GROUPS_FILE, JSON.stringify({ next: nextGroupNo, groups: list }));
    }
    if (globalDirty) { globalDirty = false; fs.writeFileSync(GLOBAL_FILE, JSON.stringify({ nextId: nextGlobalId, messages: globalMsgs })); }
  } catch (e) { /* read-only disk: fine */ }
}, 5000).unref();
const myGroups = (u) => [...groups.values()].filter(g => g.members.has(u));
function groupFor(s, id) {   // the group, only if I am in it
  const g = typeof id === 'string' ? groups.get(id) : null;
  if (!g || !g.members.has(s.uuid)) throw new HttpError(404, 'no_group');
  return g;
}
function groupView(g) {
  return {
    id: g.id, name: g.name, owner: g.owner,
    members: [...g.members].map(([u, n]) => {
      const p = players.get(u);
      return { uuid: u, name: p && p.name ? p.name : n, online: isOnline(p), role: roleOf(u) };
    }),
  };
}
function pushMessage(m) {
  messages.push(m);
  if (messages.length > KEEP_MESSAGES) messages.splice(0, messages.length - KEEP_MESSAGES);
  chatsDirty = true;
}
setInterval(() => {   // save at most every 5 seconds
  try {
    if (chatsDirty) { chatsDirty = false; fs.writeFileSync(CHATS_FILE, JSON.stringify({ nextId: nextMsgId, messages, reads: Object.fromEntries(reads) })); }
    if (giftsDirty) { giftsDirty = false; fs.writeFileSync(GIFTS_FILE, JSON.stringify(Object.fromEntries(gifts))); }
    if (statsDirty) { statsDirty = false; fs.writeFileSync(STATS_FILE, JSON.stringify(Object.fromEntries(stats))); }
  } catch (e) { /* read-only disk: fine */ }
}, 5000).unref();
const cleanText = (t) => String(t == null ? '' : t).replace(/[\u0000-\u001f\u007f\u00a7]/g, ' ').trim().slice(0, MAX_TEXT);
if (process.env.NO_ROLES_FILE !== '1') loadGroupsAndGlobal();   // (after cleanText exists)

// ---- keys (v8, v12) ----
// code -> { note, made, uuid, name, usedAt,             (v8: a key for one account, tied at its first login)
//           names: ['Main', 'Alt1', ...],             (v12: the accounts this key is for; empty = the old one-account kind)
//           discordId, discordTag,                    (v12: who got it in Discord)
//           accounts: { lowercase name: { uuid, name, at } },   (v12: which of those accounts logged in, and when)
//           deleted }                                 (v12: deleted by the owner: never works again)
const keyInfo = new Map();
const revokedKeys = new Set(String(process.env.REVOKED_KEYS || '').split(/[\s,]+/).map(k => normKey(k)).filter(Boolean));
let keysDirty = false;
let keysVersion = 0;                       // goes up on every change (the bot uses it to know when to save)
const keyEvents = new (require('events'))();   // 'revoke' | 'restore' | 'unbind' | 'delete' -> the bot can tell Discord
// The bot loads the saved keys from Discord when the server starts. Until then, a key we do not know yet
// still lets you in, but is not tied to your account (so nothing gets tied wrong before the list is back).
let keysReady = !(process.env.DISCORD_TOKEN || process.env.TOKEN);
function markKeys() { keysDirty = true; keysVersion++; }
function letters(buf) { let o = ''; for (const b of buf) o += KEY_ABC[b & 31]; return o; }
function keySig(body) { return letters(crypto.createHmac('sha256', KEY_SECRET).update('lyfx:' + body).digest().subarray(0, 8)); }
function makeKey() {
  const body = letters(crypto.randomBytes(8));
  const all = body + keySig(body);
  return 'LYFX-' + all.match(/.{4}/g).join('-');
}
// "lyfx abcd-efgh..." -> "LYFX-ABCD-EFGH-JKLM-NPQR", or '' when it does not even look like a key
function normKey(raw) {
  let t = String(raw == null ? '' : raw).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (t.startsWith('LYFX')) t = t.slice(4);
  if (t.length !== 16) return '';
  for (const c of t) if (!KEY_ABC.includes(c)) return '';
  return 'LYFX-' + t.match(/.{4}/g).join('-');
}
function validKey(code) {
  if (!code || !KEY_SECRET) return false;
  const t = code.replace(/-/g, '').slice(4);
  const a = Buffer.from(keySig(t.slice(0, 8))), b = Buffer.from(t.slice(8));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const isMcName = (s) => typeof s === 'string' && /^[A-Za-z0-9_]{3,16}$/.test(s);
// a clean key record from anything (a file, a backup, the owner's mod)
function cleanKeyRecord(v) {
  v = v && typeof v === 'object' ? v : {};
  const names = [];
  for (const n of Array.isArray(v.names) ? v.names : []) {
    if (isMcName(n) && !names.some(x => x.toLowerCase() === n.toLowerCase()) && names.length < MAX_KEY_ACCOUNTS) names.push(n);
  }
  const accounts = {};
  const src = v.accounts && typeof v.accounts === 'object' ? v.accounts : {};
  for (const [k, a] of Object.entries(src)) {
    if (!a || typeof a !== 'object' || !isMcName(a.name) || k !== a.name.toLowerCase()) continue;
    accounts[k] = { uuid: isUuid(a.uuid) ? a.uuid : null, name: a.name, at: Number(a.at) || 0 };
  }
  return {
    note: cleanText(v.note).slice(0, 40), made: Number(v.made) || 0,
    uuid: isUuid(v.uuid) ? v.uuid : null, name: isName(v.name) ? v.name : null, usedAt: Number(v.usedAt) || 0,
    names, accounts,
    discordId: /^\d{5,25}$/.test(String(v.discordId || '')) ? String(v.discordId) : null,
    discordTag: cleanText(v.discordTag).slice(0, 40) || null,
    deleted: v.deleted === true,
  };
}
function loadKeys() {
  try {
    const j = JSON.parse(fs.readFileSync(KEYS_FILE, 'utf8'));
    for (const [k, v] of Object.entries(j.keys || {})) {
      const code = normKey(k);
      if (code && v && typeof v === 'object') keyInfo.set(code, cleanKeyRecord(v));
    }
    for (const k of Array.isArray(j.revoked) ? j.revoked : []) { const c = normKey(k); if (c) revokedKeys.add(c); }
  } catch (e) { /* no file yet */ }
}
if (process.env.NO_ROLES_FILE !== '1') loadKeys();
setInterval(() => {
  if (!keysDirty) return;
  keysDirty = false;
  try { fs.writeFileSync(KEYS_FILE, JSON.stringify({ keys: Object.fromEntries(keyInfo), revoked: [...revokedKeys] })); } catch (e) { /* read-only disk */ }
}, 5000).unref();
// Checks the key a player sent at login. Gives { licensed, code, error }.
function checkLogin(who, verified, raw) {
  if (!KEYS_ON) return { licensed: true, code: null, error: null };
  if (verified && who.name.toLowerCase() === OWNER_NAME) return { licensed: true, code: null, error: null };   // the owner needs no key
  const code = normKey(raw);
  if (!code) return { licensed: false, code: null, error: raw ? 'bad' : 'missing' };
  if (!validKey(code)) return { licensed: false, code: null, error: 'bad' };
  if (revokedKeys.has(code)) return { licensed: false, code: null, error: 'revoked' };
  let info = keyInfo.get(code);
  if (!info && !keysReady) return { licensed: true, code, error: null };   // the saved list is still loading
  if (info && info.deleted) return { licensed: false, code: null, error: 'revoked' };
  // (v12) a Discord key: only the accounts written in the ticket may use it
  if (info && info.names.length) {
    const low = who.name.toLowerCase();
    if (!info.names.some(n => n.toLowerCase() === low)) return { licensed: false, code: null, error: 'not_listed' };
    const acc = info.accounts[low];
    if (acc && acc.uuid && acc.uuid !== who.uuid) return { licensed: false, code: null, error: 'used' };   // same name, another account
    if (!acc || acc.uuid !== who.uuid || acc.name !== who.name || now() - acc.at > 10 * 60 * 1000) {
      info.accounts[low] = { uuid: who.uuid, name: who.name, at: now() };
      markKeys();
    }
    return { licensed: true, code, error: null };
  }
  // (v8) the old kind: tied to the first account that uses it
  info = info || cleanKeyRecord({});
  if (info.uuid && info.uuid !== who.uuid) return { licensed: false, code: null, error: 'used' };   // one key = one account
  if (!info.uuid || info.name !== who.name) {
    if (!keyInfo.has(code) && keyInfo.size >= MAX_KEYS) return { licensed: true, code, error: null };
    info.uuid = who.uuid; info.name = who.name; info.usedAt = info.usedAt || now();
    keyInfo.set(code, info);
    markKeys();
  }
  return { licensed: true, code, error: null };
}
// the owner's mod gives back its copy of the keys (only keys we do not know get added)
function restoreKeys(list) {
  for (const e of list.slice(0, MAX_KEYS)) {
    const code = normKey(e && e.key);
    if (!code || !validKey(code)) continue;
    if ((e.revoked === true || e.deleted === true) && !revokedKeys.has(code)) { revokedKeys.add(code); markKeys(); }
    if (!keyInfo.has(code) && keyInfo.size < MAX_KEYS) {
      const rec = cleanKeyRecord(e);
      // the mod sends the accounts as a list
      if (Array.isArray(e.accounts)) for (const a of e.accounts.slice(0, MAX_KEY_ACCOUNTS)) {
        if (a && isMcName(a.name)) rec.accounts[a.name.toLowerCase()] = { uuid: isUuid(a.uuid) ? a.uuid : null, name: a.name, at: Number(a.at) || 0 };
      }
      if (typeof e.discord === 'string' && !rec.discordTag) rec.discordTag = cleanText(e.discord).slice(0, 40) || null;
      keyInfo.set(code, rec);
      markKeys();
    }
  }
}
// which accounts are playing with this key right now
function onlineWithKey(code) {
  const out = new Set();
  for (const v of sessions.values()) {
    if (v.key === code && v.licensed && now() - (v.lastSync || 0) < ONLINE_MS) out.add(v.name.toLowerCase());
  }
  return out;
}
function keyView(code) {
  const i = keyInfo.get(code) || cleanKeyRecord({});
  const online = onlineWithKey(code);
  const accounts = Object.values(i.accounts).map(a => ({ name: a.name, uuid: a.uuid, at: a.at, online: online.has(a.name.toLowerCase()) }));
  if (!i.names.length && i.uuid) accounts.push({ name: i.name || '?', uuid: i.uuid, at: i.usedAt, online: online.has(String(i.name || '').toLowerCase()) });
  return {
    key: code, note: i.note || '', made: i.made || 0, uuid: i.uuid || null, name: i.name || null, usedAt: i.usedAt || 0,
    revoked: revokedKeys.has(code), deleted: !!i.deleted,
    names: i.names, discordId: i.discordId, discordTag: i.discordTag, accounts,
  };
}
// throws everyone using this key out (they see the key screen again)
function kickKey(code, onlyNames) {
  for (const v of sessions.values()) {
    if (v.key !== code) continue;
    if (onlyNames && onlyNames.has(v.name.toLowerCase())) continue;
    v.licensed = false;
  }
}

// ---- (v12) what the Discord bot may do with keys ----
const keysApi = {
  events: keyEvents,
  enabled: () => KEYS_ON,
  version: () => keysVersion,
  ready() { keysReady = true; },
  // everything about the keys, for the backup in Discord
  snapshot: () => ({ keys: Object.fromEntries(keyInfo), revoked: [...revokedKeys] }),
  // puts a backup back (keys we already know keep what they have, and get what they were missing)
  restore(snap) {
    if (!snap || typeof snap !== 'object') return;
    for (const [k, v] of Object.entries(snap.keys || {})) {
      const code = normKey(k);
      if (!code || !validKey(code)) continue;
      const rec = cleanKeyRecord(v);
      const have = keyInfo.get(code);
      if (!have) { if (keyInfo.size < MAX_KEYS) keyInfo.set(code, rec); continue; }
      if (!have.names.length && rec.names.length) have.names = rec.names;
      if (!have.discordId && rec.discordId) { have.discordId = rec.discordId; have.discordTag = rec.discordTag; }
      if (!have.note && rec.note) have.note = rec.note;
      if (!have.made && rec.made) have.made = rec.made;
      if (rec.deleted) have.deleted = true;
      for (const [n, a] of Object.entries(rec.accounts)) if (!have.accounts[n] || (have.accounts[n].at || 0) < (a.at || 0)) have.accounts[n] = a;
      if (!have.uuid && rec.uuid) { have.uuid = rec.uuid; have.name = rec.name; have.usedAt = rec.usedAt; }
    }
    for (const k of Array.isArray(snap.revoked) ? snap.revoked : []) { const c = normKey(k); if (c) revokedKeys.add(c); }
    markKeys();
  },
  view: (code) => (keyInfo.has(code) ? keyView(code) : null),
  normKey,
  isMcName,
  maxAccounts: MAX_KEY_ACCOUNTS,
  // the key a Discord user already has (not deleted), or null
  byDiscord(discordId) {
    for (const [code, i] of keyInfo) if (i.discordId === String(discordId) && !i.deleted) return keyView(code);
    return null;
  },
  // the key (not deleted) that already has this Minecraft name, or null
  byName(name) {
    const low = String(name || '').toLowerCase();
    for (const [code, i] of keyInfo) {
      if (i.deleted || revokedKeys.has(code)) continue;
      if (i.names.some(n => n.toLowerCase() === low)) return keyView(code);
      if (!i.names.length && i.name && i.name.toLowerCase() === low) return keyView(code);
    }
    return null;
  },
  // a new key for these accounts (names: the main account first)
  create({ discordId, discordTag, names }) {
    if (!KEY_SECRET) throw new Error('no_key_secret');
    const rec = cleanKeyRecord({ names, discordId, discordTag, note: 'Discord: ' + (discordTag || discordId), made: now() });
    if (!rec.names.length) throw new Error('no_names');
    const code = makeKey();
    keyInfo.set(code, rec);
    markKeys();
    return keyView(code);
  },
  // changes which accounts a key is for (the same key stays)
  setNames(code, names) {
    const i = keyInfo.get(code);
    if (!i) return null;
    const rec = cleanKeyRecord({ names });
    if (!rec.names.length) return null;
    i.names = rec.names;
    const keep = new Set(i.names.map(n => n.toLowerCase()));
    for (const n of Object.keys(i.accounts)) if (!keep.has(n)) delete i.accounts[n];
    kickKey(code, keep);   // an account that was taken off the key stops working at once
    markKeys();
    return keyView(code);
  },
  setRevoked(code, off) {
    if (!keyInfo.has(code) && !validKey(code)) return null;
    if (off) { revokedKeys.add(code); kickKey(code); } else revokedKeys.delete(code);
    markKeys();
    return keyView(code);
  },
  remove(code) {
    const i = keyInfo.get(code);
    if (!i) return null;
    i.deleted = true;
    revokedKeys.add(code);
    kickKey(code);
    markKeys();
    return keyView(code);
  },
  list: (all) => [...keyInfo.keys()].map(keyView).filter(v => all || !v.deleted),
};
// friends lists of players seen in the last 24 h: chat needs both to have added each other
const friendsOf = (u) => { const p = players.get(u); return p ? p.friends : new Set(); };
const mutual = (a, b) => friendsOf(a).has(b) && friendsOf(b).has(a);
function limit(s, key, ms) {   // one call per "ms" for this player and this kind of call
  const k = 'last_' + key;
  if (now() - (s[k] || 0) < ms) throw new HttpError(429, 'slow_down');
  s[k] = now();
}

function isOnline(p) { return p && now() - p.lastSeen < ONLINE_MS; }

// Can "viewer" see what "target" wears?
function canSee(viewerUuid, target) {
  if (!target || !isOnline(target) || !target.share) return false;
  if (target.visibility === 'everyone') return true;
  if (target.visibility === 'friends') return target.friends.has(viewerUuid);
  return false;
}

// ---- Mojang ----
async function mojangHasJoined(name, serverId) {
  const url = 'https://sessionserver.mojang.com/session/minecraft/hasJoined?username=' +
    encodeURIComponent(name) + '&serverId=' + encodeURIComponent(serverId);
  const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (r.status !== 200) return null;
  const j = await r.json();
  return isUuid(j.id) ? { uuid: j.id, name: j.name } : null;
}

async function mojangLookup(name) {
  const r = await fetch('https://api.minecraftservices.com/minecraft/profile/lookup/name/' + encodeURIComponent(name),
    { signal: AbortSignal.timeout(8000) });
  if (r.status === 404 || r.status === 204) return null;
  if (r.status !== 200) throw new HttpError(502, 'mojang_error');
  const j = await r.json();
  return isUuid(j.id) ? { uuid: j.id, name: j.name } : null;
}

// the uuid a cracked (offline) account gets in Minecraft: md5 of "OfflinePlayer:<name>"
function offlineUuid(name) {
  const h = crypto.createHash('md5').update('OfflinePlayer:' + name).digest();
  h[6] = (h[6] & 0x0f) | 0x30;
  h[8] = (h[8] & 0x3f) | 0x80;
  return h.toString('hex');
}

function devUuid(name) {
  return crypto.createHash('sha1').update('lyricsfx-dev:' + name.toLowerCase()).digest('hex').slice(0, 32);
}

// ---- routes ----
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;

  if (req.method === 'GET' && path === '/') {
    return send(res, 200, { ok: true, name: 'LyricsFx relay', version: 12, discordKeys: !!(process.env.DISCORD_TOKEN || process.env.TOKEN), auras: true, newRanks: true, perms: true, offlineLogin: true, chat: true, leaderboard: true, groups: true, globalChat: true, keys: KEYS_ON, players: players.size, dev: DEV_MODE });
  }

  if (req.method === 'GET' && path === '/challenge') {
    if (challenges.size > 5000) throw new HttpError(503, 'busy');
    const serverId = crypto.randomBytes(12).toString('hex');
    challenges.set(serverId, now() + 2 * 60 * 1000);
    return send(res, 200, { serverId });
  }

  if (req.method === 'POST' && path === '/login') {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?').toString().split(',')[0].trim();
    const l = loginsByIp.get(ip) || { count: 0, reset: now() + 60000 };
    if (l.reset < now()) { l.count = 0; l.reset = now() + 60000; }
    if (++l.count > 30) throw new HttpError(429, 'too_many_logins');
    loginsByIp.set(ip, l);

    const b = await readJson(req);
    if (typeof b.serverId !== 'string' || !isName(b.name)) throw new HttpError(400, 'bad_request');
    const exp = challenges.get(b.serverId);
    if (!exp || exp < now()) throw new HttpError(400, 'bad_challenge');
    challenges.delete(b.serverId);

    let who;
    let verified = true;
    if (DEV_MODE && b.offline !== true) who = { uuid: devUuid(b.name), name: b.name };
    else if (b.offline === true) {
      // cracked account: nothing can be proven, so it works like a normal player but is never trusted
      who = { uuid: offlineUuid(b.name), name: b.name };
      verified = false;
    } else who = await mojangHasJoined(b.name, b.serverId);
    if (!who) throw new HttpError(401, 'minecraft_login_failed');

    const lic = checkLogin(who, verified, b.key);
    const token = crypto.randomBytes(24).toString('hex');
    sessions.set(token, { uuid: who.uuid, name: who.name, verified, expires: now() + SESSION_MS, lastSync: 0, licensed: lic.licensed, key: lic.code });
    return send(res, 200, { token, uuid: who.uuid, name: who.name, verified, keysRequired: KEYS_ON, licensed: lic.licensed, keyError: lic.error });
  }

  if (req.method === 'POST' && path === '/sync') {
    const s = auth(req);
    if (now() - s.lastSync < 1000) throw new HttpError(429, 'slow_down');
    s.lastSync = now();
    const b = await readJson(req);

    // 1) save my own state
    const p = players.get(s.uuid) || { friends: new Set(), look: cleanLook(null) };
    p.name = s.name;
    p.verified = s.verified !== false;
    p.lastSeen = now();
    const mine = b.profile && typeof b.profile === 'object' ? b.profile : {};
    p.share = mine.share === true;
    p.visibility = VISIBILITY.has(mine.visibility) ? mine.visibility : 'friends';
    p.look = cleanLook(mine.look);
    p.friends = cleanFriends(mine.friends);
    p.friends.delete(s.uuid);
    // which server I am on (only friends see it, and only if I allow it)
    p.server = mine.showServer === false ? '' : cleanText(mine.server).slice(0, 64);
    // kill counter: never goes down, and can only grow a little per sync (a light anti-cheat)
    const rep = Number.isInteger(mine.kills) ? Math.max(0, Math.min(1000000, mine.kills)) : 0;
    const known = stats.get(s.uuid);
    if (p.kills === undefined) p.kills = Math.max(rep, known ? known.kills : 0);   // after a restart: the saved count is kept
    else p.kills = Math.max(p.kills, Math.min(rep, p.kills + 20));
    players.set(s.uuid, p);
    // the leaderboard list
    if (!known || known.kills !== p.kills || known.name !== p.name || now() - known.seen > 60000) {
      if (known || stats.size < MAX_STATS) { stats.set(s.uuid, { name: p.name, kills: p.kills, seen: now() }); statsDirty = true; }
    }

    // the owner's mod keeps a copy of the keys (who uses which, which are turned off) and gives it back after the server slept
    if (isOwnerSession(s) && Array.isArray(b.keysBackup)) restoreKeys(b.keysBackup);

    // the owner's mod keeps a copy of the ranks and gives it back after the server slept
    if (isOwnerSession(s) && Array.isArray(b.rolesBackup)) {
      let changed = false;
      for (const e of b.rolesBackup.slice(0, MAX_ROLES)) {
        if (!e || !isUuid(e.uuid) || !ROLE_IDS.has(e.role) || !isName(e.name)) continue;
        if (!roles.has(e.uuid) && roles.size < MAX_ROLES) { roles.set(e.uuid, { role: e.role, name: e.name }); changed = true; }
      }
      if (changed) saveRoles();
    }

    // the owner's mod keeps a copy of the permissions too (v11)
    if (isOwnerSession(s) && Array.isArray(b.permsBackup)) {
      let changed = false;
      for (const e of b.permsBackup.slice(0, MAX_ROLES)) {
        if (e && !perms.has(e.uuid) && addPerms(e.uuid, e.name, e.perms)) changed = true;
      }
      if (changed) savePerms();
    }

    // 2) what do the players near me wear?
    const out = {};
    const query = Array.isArray(b.query) ? b.query.slice(0, MAX_QUERY) : [];
    for (const u of query) {
      if (!isUuid(u) || u === s.uuid) continue;
      const t = players.get(u);
      if (canSee(s.uuid, t)) out[u] = { name: t.name, ...t.look };
    }

    // 3) how are my friends doing?
    const fr = {};
    for (const u of p.friends) {
      const t = players.get(u);
      fr[u] = {
        name: t ? t.name : null,
        online: !!(t && isOnline(t)),
        mutual: !!(t && t.friends.has(s.uuid)),
      };
      fr[u].kills = fr[u].mutual ? (t.kills || 0) : 0;
      fr[u].role = roleOf(u);
      fr[u].server = fr[u].mutual && fr[u].online ? (t.server || '') : '';
    }
    // friend requests: players who added me, but I did not add them back yet
    const requests = [];
    for (const [u, t] of players) {
      if (u !== s.uuid && t.friends.has(s.uuid) && !p.friends.has(u)) {
        requests.push({ uuid: u, name: t.name, online: isOnline(t) });
        if (requests.length >= 30) break;
      }
    }
    // 4) ranks (shown in the tab list): of nearby players, tab list players, me and my friends
    const rl = {};
    const want = new Set([s.uuid, ...query.filter(isUuid), ...p.friends]);
    for (const u of want) {
      const rr = roleOf(u);
      if (rr) rl[u] = rr;
    }
    // 5) kill counts (for the kill rank icons in the tab list): of the players I asked about
    const kl = {};
    for (const u of query) {
      if (!isUuid(u)) continue;
      const t = players.get(u) || stats.get(u);
      if (t && t.kills > 0) kl[u] = t.kills;
    }
    const answer = { players: out, friends: fr, roles: rl, requests, kills: kl };
    if (isOwnerSession(s)) answer.roleList = roleList();
    answer.perms = permsOf(s.uuid);                          // (v11) what I am allowed to do
    if (isOwnerSession(s)) answer.permList = permList();
    const g = gifts.get(s.uuid);   // coins the owner gave me
    if (g && g.length) { answer.coinGifts = g; gifts.delete(s.uuid); giftsDirty = true; }
    return send(res, 200, answer);
  }

  // the leaderboard of ALL LyricsFx players: the best 100, and where I am
  if (req.method === 'POST' && path === '/leaderboard') {
    const s = auth(req);
    limit(s, 'board', 3000);
    const all = [...stats].filter(([, v]) => v.kills > 0)
      .sort((a, b) => b[1].kills - a[1].kills || a[1].name.localeCompare(b[1].name));
    const top = all.slice(0, 100).map(([u, v]) => ({ uuid: u, name: v.name, kills: v.kills, role: roleOf(u), online: isOnline(players.get(u)) }));
    const mineIdx = all.findIndex(([u]) => u === s.uuid);
    const me = stats.get(s.uuid);
    return send(res, 200, { top, total: all.length, me: { rank: mineIdx < 0 ? 0 : mineIdx + 1, kills: me ? me.kills : 0 } });
  }

  if (req.method === 'POST' && path === '/roles/set') {
    const s = auth(req);
    if (!isOwnerSession(s)) throw new HttpError(403, 'owner_only');
    const b = await readJson(req);
    if (!isUuid(b.uuid) || !isName(b.name)) throw new HttpError(400, 'bad_player');
    if (b.role === 'none') {
      roles.delete(b.uuid);
    } else {
      if (!ROLE_IDS.has(b.role)) throw new HttpError(400, 'bad_role');
      if (roleOf(b.uuid) === 'owner') throw new HttpError(400, 'is_owner');
      if (!roles.has(b.uuid) && roles.size >= MAX_ROLES) throw new HttpError(400, 'too_many');
      roles.set(b.uuid, { role: b.role, name: b.name });
    }
    saveRoles();
    return send(res, 200, { ok: true, roleList: roleList() });
  }

  // (v11) owner only: give or take a permission. { uuid, name, perm: 'skip', on: true / false }
  if (req.method === 'POST' && path === '/perms/set') {
    const s = auth(req);
    if (!isOwnerSession(s)) throw new HttpError(403, 'owner_only');
    const b = await readJson(req);
    if (!isUuid(b.uuid) || !isName(b.name)) throw new HttpError(400, 'bad_player');
    if (!PERM_IDS.has(b.perm)) throw new HttpError(400, 'bad_perm');
    if (b.on) {
      if (!perms.has(b.uuid) && perms.size >= MAX_ROLES) throw new HttpError(400, 'too_many');
      addPerms(b.uuid, b.name, [b.perm]);
    } else {
      const e = perms.get(b.uuid);
      if (e) { e.perms.delete(b.perm); if (!e.perms.size) perms.delete(b.uuid); }
    }
    savePerms();
    return send(res, 200, { ok: true, permList: permList() });
  }

  if (req.method === 'POST' && path === '/lookup') {
    const s = auth(req);
    if (now() - (s.lastLookup || 0) < 1500) throw new HttpError(429, 'slow_down');
    s.lastLookup = now();
    const b = await readJson(req);
    if (!isName(b.name)) throw new HttpError(400, 'bad_name');
    const key = b.name.toLowerCase();

    // players who are on the relay are found without asking Mojang
    for (const [uuid, p] of players) {
      if (p.name && p.name.toLowerCase() === key) return send(res, 200, { uuid, name: p.name });
    }
    const cached = lookups.get(key);
    if (cached && now() - cached.at < 10 * 60 * 1000) return send(res, 200, { uuid: cached.uuid, name: cached.name });

    let found;
    if (DEV_MODE) found = { uuid: devUuid(b.name), name: b.name };
    else found = await mojangLookup(b.name);
    if (!found) found = { uuid: offlineUuid(b.name), name: b.name }; // maybe a cracked player who was not seen yet
    lookups.set(key, { ...found, at: now() });
    return send(res, 200, found);
  }

  // ---- coins: only the owner can give them ----
  if (req.method === 'POST' && path === '/coins/give') {
    const s = auth(req);
    if (!isOwnerSession(s)) throw new HttpError(403, 'owner_only');
    limit(s, 'coins', 1000);
    const b = await readJson(req);
    if (!isUuid(b.uuid)) throw new HttpError(400, 'bad_player');
    if (!Number.isInteger(b.amount) || b.amount < 1 || b.amount > 100000) throw new HttpError(400, 'bad_amount');
    const list = gifts.get(b.uuid) || [];
    list.push({ from: s.name, amount: b.amount, time: now() });
    gifts.set(b.uuid, list.slice(-50));
    giftsDirty = true;
    return send(res, 200, { ok: true });
  }

  // ---- chat: only between friends who added each other ----
  if (req.method === 'POST' && path === '/chat/send') {
    const s = auth(req);
    limit(s, 'chat', 300);
    const b = await readJson(req);
    const text = cleanText(b.text);
    if (!isUuid(b.to) || !text) throw new HttpError(400, 'bad_message');
    if (!mutual(s.uuid, b.to)) throw new HttpError(403, 'not_friends');
    const m = { id: nextMsgId++, from: s.uuid, to: b.to, text, time: now() };
    messages.push(m);
    if (messages.length > KEEP_MESSAGES) messages.splice(0, messages.length - KEEP_MESSAGES);
    typing.delete(s.uuid + '|' + b.to);
    chatsDirty = true;
    return send(res, 200, { message: m });
  }

  if (req.method === 'POST' && path === '/chat/poll') {
    const s = auth(req);
    limit(s, 'poll', 700);
    const b = await readJson(req);
    const since = Math.max(0, Number(b.since) || 0);
    const mine = myGroups(s.uuid);
    const inGroup = new Set(mine.map(g => g.id));
    const out = [];
    for (let i = messages.length - 1; i >= 0; i--) {   // newest first, stop at "since"
      const m = messages[i];
      if (m.id <= since) break;
      if (m.group ? inGroup.has(m.group) : (m.from === s.uuid || m.to === s.uuid)) out.push(m);
      if (out.length >= 300) break;
    }
    out.reverse();
    // global chat: only when the mod asks for it (globalSince >= 0). The first time: the newest 50.
    let globalOut;
    const gs = Number(b.globalSince);
    if (Number.isFinite(gs) && gs >= 0) {
      globalOut = [];
      for (let i = globalMsgs.length - 1; i >= 0; i--) {
        const m = globalMsgs[i];
        if (m.id <= gs) break;
        globalOut.push(m);
        if (globalOut.length >= (gs === 0 ? 50 : 150)) break;
      }
      globalOut.reverse();
    }
    const t = now();
    const typingNow = [];
    for (const [k, v] of typing) {
      const [from, to] = k.split('|');
      if (to === s.uuid && t - v < 5000) typingNow.push(from);
    }
    const rd = {};
    for (const f of friendsOf(s.uuid)) {
      const r = reads.get(f + '>' + s.uuid);   // how far friend f has read MY messages
      if (r) rd[f] = r;
    }
    const answer = { messages: out, typing: typingNow, reads: rd, now: t, groups: mine.map(groupView) };
    if (globalOut) {
      answer.global = globalOut;
      answer.globalDeleted = globalDeleted;
      let on = 0;
      for (const p of players.values()) if (isOnline(p)) on++;
      answer.globalOnline = on;
    }
    return send(res, 200, answer);
  }

  if (req.method === 'POST' && path === '/chat/typing') {
    const s = auth(req);
    limit(s, 'typing', 1500);
    const b = await readJson(req);
    if (isUuid(b.to) && mutual(s.uuid, b.to)) typing.set(s.uuid + '|' + b.to, now());
    return send(res, 200, { ok: true });
  }

  if (req.method === 'POST' && path === '/chat/read') {
    const s = auth(req);
    limit(s, 'read', 500);
    const b = await readJson(req);
    if (!isUuid(b.with)) throw new HttpError(400, 'bad_player');
    const key = s.uuid + '>' + b.with;
    const upTo = Math.max(0, Number(b.upTo) || 0);
    if ((reads.get(key) || 0) < upTo) { reads.set(key, upTo); chatsDirty = true; }
    return send(res, 200, { ok: true });
  }

  // ---- keys (owner only): make, list, turn off, free ----
  if (req.method === 'POST' && path.startsWith('/keys/')) {
    const s = auth(req);
    if (!isOwnerSession(s)) throw new HttpError(403, 'owner_only');
    if (!KEY_SECRET) throw new HttpError(409, 'no_key_secret');
    const b = await readJson(req);
    if (path === '/keys/create') {
      limit(s, 'keys', 1000);
      const count = Math.max(1, Math.min(50, Number(b.count) || 1));
      const note = cleanText(b.note).slice(0, 40);
      const out = [];
      for (let i = 0; i < count; i++) {
        const code = makeKey();
        if (keyInfo.size < MAX_KEYS) keyInfo.set(code, cleanKeyRecord({ note, made: now() }));
        out.push(keyView(code));
      }
      markKeys();
      return send(res, 200, { keys: out, keysOn: KEYS_ON });
    }
    if (path === '/keys/list') {
      if (Array.isArray(b.backup)) restoreKeys(b.backup);
      const list = keysApi.list(b.all === true).sort((x, y) => (y.made || 0) - (x.made || 0)).slice(0, 2000);
      return send(res, 200, { keys: list, keysOn: KEYS_ON, v: 12 });
    }
    const code = normKey(b.key);
    if (!code || !validKey(code)) throw new HttpError(400, 'bad_key');
    let view;
    if (path === '/keys/revoke') {   // turn a key off: whoever uses it loses access at once
      view = keysApi.setRevoked(code, true);
      keyEvents.emit('revoke', view);
    } else if (path === '/keys/restore') {   // turn it on again
      view = keysApi.setRevoked(code, false);
      keyEvents.emit('restore', view);
    } else if (path === '/keys/unbind') {    // free it: forget which accounts used it
      const i = keyInfo.get(code);
      if (i) { i.uuid = null; i.name = null; i.usedAt = 0; i.accounts = {}; }
      kickKey(code);
      markKeys();
      view = keyView(code);
      keyEvents.emit('unbind', view);
    } else if (path === '/keys/delete') {    // (v12) delete for ever: it never works again
      view = keysApi.remove(code) || keyView(code);
      revokedKeys.add(code);
      keyEvents.emit('delete', view);
    } else throw new HttpError(404, 'not_found');
    return send(res, 200, { key: view });
  }

  // ---- global chat: every LyricsFx player ----
  if (req.method === 'POST' && path === '/global/send') {
    const s = auth(req);
    limit(s, 'global', 2000);   // one message every 2 seconds
    const b = await readJson(req);
    const text = cleanText(b.text).slice(0, 200);
    if (!text) throw new HttpError(400, 'bad_message');
    const m = { id: nextGlobalId++, from: s.uuid, name: s.name, role: roleOf(s.uuid), verified: s.verified !== false, text, time: now() };
    globalMsgs.push(m);
    if (globalMsgs.length > KEEP_GLOBAL) globalMsgs.splice(0, globalMsgs.length - KEEP_GLOBAL);
    globalDirty = true;
    return send(res, 200, { message: m });
  }

  if (req.method === 'POST' && path === '/global/delete') {
    const s = auth(req);
    if (!(isOwnerSession(s) || STAFF.has(roleOf(s.uuid)))) throw new HttpError(403, 'staff_only');
    const b = await readJson(req);
    const id = Number(b.id);
    const i = globalMsgs.findIndex(m => m.id === id);
    if (i >= 0) {
      globalMsgs.splice(i, 1);
      globalDeleted.push(id);
      if (globalDeleted.length > 100) globalDeleted.splice(0, globalDeleted.length - 100);
      globalDirty = true;
    }
    return send(res, 200, { ok: true });
  }

  // ---- group chats: made by a player, with friends who added them back ----
  if (req.method === 'POST' && path === '/group/create') {
    const s = auth(req);
    limit(s, 'group', 1000);
    const b = await readJson(req);
    const name = cleanText(b.name).slice(0, 24) || 'Group';
    if (myGroups(s.uuid).length >= MAX_MY_GROUPS) throw new HttpError(400, 'too_many_groups');
    if (groups.size >= MAX_GROUPS) throw new HttpError(503, 'busy');
    const members = new Map([[s.uuid, s.name]]);
    for (const u of Array.isArray(b.members) ? b.members : []) {
      if (!isUuid(u) || u === s.uuid || !mutual(s.uuid, u)) continue;
      const p = players.get(u);
      members.set(u, p && p.name ? p.name : '?');
      if (members.size >= MAX_MEMBERS) break;
    }
    if (members.size < 2) throw new HttpError(400, 'need_friends');
    const g = { id: 'g' + (nextGroupNo++) + crypto.randomBytes(3).toString('hex'), name, owner: s.uuid, members, created: now() };
    groups.set(g.id, g);
    groupsDirty = true;
    pushMessage({ id: nextMsgId++, from: s.uuid, name: s.name, group: g.id, text: '★ ' + s.name + ' made the group "' + name + '"', time: now(), system: true });
    return send(res, 200, { group: groupView(g) });
  }

  if (req.method === 'POST' && path === '/group/add') {
    const s = auth(req);
    limit(s, 'group', 1000);
    const b = await readJson(req);
    const g = groupFor(s, b.group);
    if (!isUuid(b.uuid) || !mutual(s.uuid, b.uuid)) throw new HttpError(403, 'not_friends');
    if (g.members.has(b.uuid)) return send(res, 200, { group: groupView(g) });
    if (g.members.size >= MAX_MEMBERS) throw new HttpError(400, 'group_full');
    if (myGroups(b.uuid).length >= MAX_MY_GROUPS) throw new HttpError(400, 'too_many_groups');
    const p = players.get(b.uuid);
    const nm = p && p.name ? p.name : '?';
    g.members.set(b.uuid, nm);
    groupsDirty = true;
    pushMessage({ id: nextMsgId++, from: s.uuid, name: s.name, group: g.id, text: '+ ' + s.name + ' added ' + nm, time: now(), system: true });
    return send(res, 200, { group: groupView(g) });
  }

  if (req.method === 'POST' && path === '/group/kick') {
    const s = auth(req);
    limit(s, 'group', 1000);
    const b = await readJson(req);
    const g = groupFor(s, b.group);
    if (g.owner !== s.uuid) throw new HttpError(403, 'owner_only');
    if (!isUuid(b.uuid) || b.uuid === s.uuid || !g.members.has(b.uuid)) throw new HttpError(400, 'bad_player');
    const nm = g.members.get(b.uuid);
    g.members.delete(b.uuid);
    groupsDirty = true;
    pushMessage({ id: nextMsgId++, from: s.uuid, name: s.name, group: g.id, text: '- ' + s.name + ' removed ' + nm, time: now(), system: true });
    return send(res, 200, { group: groupView(g) });
  }

  if (req.method === 'POST' && path === '/group/leave') {
    const s = auth(req);
    limit(s, 'group', 1000);
    const b = await readJson(req);
    const g = groupFor(s, b.group);
    g.members.delete(s.uuid);
    if (g.members.size === 0) groups.delete(g.id);
    else {
      if (g.owner === s.uuid) g.owner = g.members.keys().next().value;   // the next person runs the group
      pushMessage({ id: nextMsgId++, from: s.uuid, name: s.name, group: g.id, text: '- ' + s.name + ' left the group', time: now(), system: true });
    }
    groupsDirty = true;
    return send(res, 200, { ok: true });
  }

  if (req.method === 'POST' && path === '/group/rename') {
    const s = auth(req);
    limit(s, 'group', 1000);
    const b = await readJson(req);
    const g = groupFor(s, b.group);
    const name = cleanText(b.name).slice(0, 24);
    if (!name) throw new HttpError(400, 'bad_name');
    g.name = name;
    groupsDirty = true;
    pushMessage({ id: nextMsgId++, from: s.uuid, name: s.name, group: g.id, text: '✎ ' + s.name + ' renamed the group to "' + name + '"', time: now(), system: true });
    return send(res, 200, { group: groupView(g) });
  }

  if (req.method === 'POST' && path === '/group/send') {
    const s = auth(req);
    limit(s, 'chat', 300);
    const b = await readJson(req);
    const g = groupFor(s, b.group);
    const text = cleanText(b.text);
    if (!text) throw new HttpError(400, 'bad_message');
    g.members.set(s.uuid, s.name);
    const m = { id: nextMsgId++, from: s.uuid, name: s.name, group: g.id, text, time: now() };
    pushMessage(m);
    return send(res, 200, { message: m });
  }

  throw new HttpError(404, 'not_found');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (e instanceof HttpError) return send(res, e.code, { error: e.message });
    console.error('Error:', e && e.message);
    send(res, 500, { error: 'server_error' });
  });
});
server.requestTimeout = 15000;

// tidy up old stuff every minute
setInterval(() => {
  const t = now();
  for (const [k, v] of challenges) if (v < t) challenges.delete(k);
  for (const [k, v] of sessions) if (v.expires < t) sessions.delete(k);
  for (const [k, v] of players) if (t - v.lastSeen > FORGET_MS) players.delete(k);
  for (const [k, v] of loginsByIp) if (v.reset < t) loginsByIp.delete(k);
  for (const [k, v] of lookups) if (t - v.at > 60 * 60 * 1000) lookups.delete(k);
  for (const [k, v] of typing) if (t - v > 10000) typing.delete(k);
}, 60 * 1000).unref();

if (require.main === module) {
  server.listen(PORT, () => console.log(`LyricsFx relay running on port ${PORT}` + (DEV_MODE ? ' (DEV MODE: no Minecraft check!)' : '')));
  // (v12) the Discord bot runs inside this server (so it is online whenever the server is)
  if (process.env.DISCORD_TOKEN || process.env.TOKEN) {
    try { require('./bot.js').start({ keys: keysApi }); }
    catch (e) { console.error('Discord bot could not start:', e && e.message); keysApi.ready(); }
  }
}
module.exports = { server, roles, keysApi };
