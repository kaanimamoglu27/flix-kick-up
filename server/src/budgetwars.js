'use strict';
// Budget Wars Arena: duels, votes, reactions, player names and reports. Pure data + rules (no sockets, see net.js).
// A player is known to others only by a public id derived from the private install id, so ids seen in a duel cannot be
// used to act as that player. Every document is rebuilt field by field: nothing the client adds gets stored.
const crypto = require('crypto');
const DAY = 24 * 3600 * 1000, KEEP = 7 * DAY, NAME_KEEP = 180 * DAY;
const MAX = { duels: 2000, votes: 40000, reacts: 20000, names: 50000 };
const REACTS = ['\u{1F525}', '\u{1F602}', '\u{1F924}', '\u{1F922}'];
const ID = /^[A-Za-z0-9]{4,24}$/, KEY = /^[A-Za-z0-9_-]{1,24}$/;
const PUBLIC = ['duels', 'votes', 'reacts'];
const HIDE_AT = 3; // reports from this many different players take a duel down

const store = { duels: new Map(), votes: new Map(), reacts: new Map(), names: new Map() };
const reports = new Map(); // duel id -> Set(pid)
const hidden = new Map();  // duel id -> time

const publicId = (uid) => crypto.createHash('sha256').update('flix-bw:' + uid).digest('hex').slice(0, 20);
const text = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
const num = (v, lo, hi) => { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo; };

function avatar(a) {
  if (!a || typeof a !== 'object') return null;
  const o = {}; for (const k of ['s', 'c', 'e', 'm', 'h', 'a']) o[k] = Math.floor(num(a[k], 0, 99)); return o;
}
function side(p) {
  if (!p || typeof p !== 'object' || !Array.isArray(p.owned)) throw new Error('bad duel');
  const owned = [...new Set(p.owned.filter((x) => KEY.test(x)))].slice(0, 40), paid = {};
  for (const k of owned) if (p.paid && Object.prototype.hasOwnProperty.call(p.paid, k)) paid[k] = num(p.paid[k], 0, 1000);
  return { name: text(p.name, 12) || 'Oyuncu', av: avatar(p.av), owned, paid, total: num(p.total, -1000, 10000), me: p.me ? 1 : 0 };
}
function dropDuel(id) {
  const out = []; if (store.duels.delete(id)) out.push({ coll: 'duels', id, data: null });
  for (const c of ['votes', 'reacts']) for (const [k, v] of store[c]) if (v.d === id) { store[c].delete(k); out.push({ coll: c, id: k, data: null }); }
  reports.delete(id); return out;
}

const rules = {
  duels(pid, id, d, now) {
    if (!ID.test(id)) throw new Error('bad id');
    if (hidden.has(id)) throw new Error('hidden');
    if (store.duels.has(id)) return []; // both players of a match may post it: the first one stays
    let mine = 0; for (const v of store.duels.values()) if (v.by === pid && now - v.t < DAY) mine++;
    if (mine >= 30) throw new Error('too many');
    if (!KEY.test(d.cat || '')) throw new Error('bad duel');
    // an older time is allowed: the owner's phone puts its duel back after a server restart
    const t = num(d.t, now - KEEP, now);
    return [{ coll: 'duels', id, data: { id, cat: d.cat, budget: num(d.budget, 1, 1000), cap: text(d.cap, 40), t, by: pid, a: side(d.a), b: side(d.b) } }];
  },
  votes(pid, id, v, now) {
    const d = store.duels.get(v.d); if (!d || id !== v.d + '_' + pid) throw new Error('bad vote');
    if (d.by === pid) throw new Error('own duel');
    if (store.votes.has(id)) return []; // the first vote counts
    const t = num(v.t, d.t, now); if (t - d.t > DAY) throw new Error('closed');
    if (v.p !== 'a' && v.p !== 'b') throw new Error('bad vote');
    return [{ coll: 'votes', id, data: { d: v.d, u: pid, p: v.p, t, w: Math.floor(num(v.w || 1, 1, MAX_W)) } }];
  },
  reacts(pid, id, v, now) {
    if (!store.duels.has(v.d) || id !== v.d + '_' + pid || !REACTS.includes(v.r)) throw new Error('bad reaction');
    return [{ coll: 'reacts', id, data: { d: v.d, u: pid, r: v.r, t: now } }];
  },
  names(pid, id, v, now) {
    if (!id || id.length > 24 || /[\u0000-\u001f]/.test(id)) throw new Error('bad name');
    const old = store.names.get(id); if (old && old.uid !== pid) throw new Error('taken');
    for (const [k, o] of store.names) if (o.uid === pid && k !== id) store.names.delete(k); // one name per player
    store.names.set(id, { uid: pid, n: text(v.n, 12), t: now }); return [];
  },
  reports(pid, id, v, now) {
    const d = store.duels.get(v.d); if (!d || id !== v.d + '_' + pid) throw new Error('bad report');
    if (!reports.has(v.d)) reports.set(v.d, new Set()); const s = reports.get(v.d); s.add(pid);
    if (s.size < HIDE_AT) return [];
    hidden.set(v.d, now); return dropDuel(v.d);
  },
};
const MAX_W = 2;

function set(pid, coll, id, data, now) {
  if (!Object.prototype.hasOwnProperty.call(rules, coll)) throw new Error('bad collection');
  if (typeof id !== 'string' || !data || typeof data !== 'object') throw new Error('bad data');
  if (MAX[coll] && store[coll].size >= MAX[coll] && !store[coll].has(id)) { prune(now); if (store[coll].size >= MAX[coll]) throw new Error('full'); }
  const changes = rules[coll](pid, id, data, now);
  for (const c of changes) if (c.data) store[c.coll].set(c.id, c.data);
  return changes;
}
function get(coll, id) {
  if (coll !== 'names' && !PUBLIC.includes(coll)) throw new Error('bad collection');
  return store[coll].get(String(id)) || null;
}
function snapshot(coll) { if (!PUBLIC.includes(coll)) throw new Error('bad collection'); return [...store[coll]]; }
function prune(now) {
  for (const [id, d] of store.duels) if (now - d.t > KEEP) dropDuel(id);
  for (const [k, v] of store.names) if (now - v.t > NAME_KEEP) store.names.delete(k);
  for (const [k, t] of hidden) if (now - t > KEEP) hidden.delete(k);
}
function dump() {
  const o = { reports: [...reports].map(([k, s]) => [k, [...s]]), hidden: [...hidden] };
  for (const c of Object.keys(store)) o[c] = [...store[c]]; return o;
}
function load(o) {
  if (!o) return;
  for (const c of Object.keys(store)) for (const [k, v] of o[c] || []) store[c].set(k, v);
  for (const [k, s] of o.reports || []) reports.set(k, new Set(s));
  for (const [k, t] of o.hidden || []) hidden.set(k, t);
}
const stats = () => ({ bwDuels: store.duels.size, bwVotes: store.votes.size });
module.exports = { publicId, set, get, snapshot, prune, dump, load, stats };
