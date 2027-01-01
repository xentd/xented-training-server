// XENTED TRAINING SERVER  (GPL-3.0)
// One file, no dependencies. Runs on Node 18+ or Bun.   node server.js
// One port answers three things:
//   * slither.io 2.0.2 (AIR app, raw TCP, 4-byte then 2-byte lengths)
//   * Wyrm / web-style clients (WebSocket at /slither)
//   * the owner's control page (plain HTTP)
// Speaks protocol 16. Speeds, turning and body rules are the ones measured on the official servers.
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// On your own computer: results and the owner key are kept in xented-data.json beside the program.
const HOSTED = !!process.env.PORT, PORT = +(process.env.PORT || 4444);
const DATA = process.env.DATA_FILE || (HOSTED ? '' : path.join(/^(node|bun)(\.exe)?$/i.test(path.basename(process.execPath)) ? process.cwd() : path.dirname(process.execPath), 'xented-data.json'));
let saved = {}; if (DATA) try { saved = JSON.parse(fs.readFileSync(DATA, 'utf8')); } catch {}
const KEY = process.env.ADMIN_KEY || saved.key || crypto.randomBytes(4).toString('hex');
const MAX_PLAYERS = +(process.env.MAX_PLAYERS || 12);

// ---------------------------------------------------------------- game constants (official 'a' packet, Dec 2026)
const TAU = Math.PI * 2, A16 = TAU / 65535;
const C = { mscps: 430, sector: 300, spangdv: 4.8, nsp1: 5.39, nsp2: 0.4, nsp3: 14, mamu: 0.033, mamu2: 0.029, cst: 0.43, proto: 16, msl: 42 };
// Battledome, measured from ten recorded games on the real EU server (December 2026), checked against video of it:
// map, ring and start ring in game units; 62 fixed start spots facing the centre; everyone starts 2 long and is given 27 more, one
// per step; a boost drops one orb every 183.3 ms and costs 1.085 times what that orb is worth; its clock runs 1.25% slow.
const BD = { radius: 3512, sector: 256, ring: 1800, start: 2656, spots: 62, len: 2, grown: 29, orb: 183.3, cost: .003458, k: .9875, big: 1.5, food: 5000 };
const frac = f => f >= 1 ? f % 1 : Math.max(0, f);          // growth still owed is paid out one piece per step; only the part-piece is shown
const SERVER_NO = 1337;   // shown in the game's corner as 'server 1337'
const AOI = 2100, TICK = 8;
const fmlt = [], fpsl = [0];
for (let i = 0; i <= C.mscps; i++) { fmlt.push(i >= C.mscps ? fmlt[i - 1] : Math.pow(1 - i / C.mscps, 2.25)); if (i) fpsl.push(fpsl[i - 1] + 1 / fmlt[i - 1]); }
const scoreOf = (sct, fam) => { const k = Math.min(sct, C.mscps); return Math.floor((fpsl[k] + fam / fmlt[k] - 1) * 15 - 5); };
const boardFor = v => { v = Math.max(0, v) + 0.02; let k = 1; while (k < C.mscps && (fpsl[k + 1] - 1) * 15 - 5 <= v) k++; return [k, Math.min(0.99999, ((v + 5) / 15 + 1 - fpsl[k]) * fmlt[k])]; };
const wrap = a => { a %= TAU; return a < 0 ? a + TAU : a; };
const adiff = (a, b) => { let d = (a - b) % TAU; if (d < -Math.PI) d += TAU; if (d > Math.PI) d -= TAU; return d; };
let simT = null;                          // set only while the hidden practice dome takes a step
const R = Math.random, now = () => simT ?? globalThis.__now ?? performance.now(), clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
const med = a => a.length ? [...a].sort((x, y) => x - y)[a.length >> 1] : 0;
const sd = a => { const m = mean(a); return a.length ? Math.sqrt(mean(a.map(x => (x - m) ** 2))) : 0; };

// ---------------------------------------------------------------- training modes
const MODES = {
  lab:    { title: 'Movement lab', info: 'Empty map. Hit the glowing targets while the board reads your steering.', bots: 0, size: 30, radius: 2600, food: 0, mind: 'forage' },
  dome:   { title: 'The Dome', info: 'Like Battledome: everyone charges the middle, grows fast and rejoins fast.', bots: 18, size: BD.len, radius: BD.radius, food: .6, mind: 'pro', dome: true },
  battle: { title: 'Battle Dome', info: 'The Dome with no bots. Green ring, edge spawns and fast growth, just you and your mates.', bots: 0, size: BD.len, radius: BD.radius, food: .6, mind: 'pro', dome: true },
  arena:  { title: 'Battle arena', info: 'A full lobby of mixed bots: farmers, hunters and coilers.', bots: 16, size: 20, radius: 3200, food: 2.2, mind: 'mix' },
  duel:   { title: '1v1 duel', info: 'One bot, your size, always hunting you.', bots: 1, size: 60, radius: 1500, food: 1.2, mind: 'pro' },
  escape: { title: 'Coil escape', info: 'You start inside a coil that keeps closing. Find the gap and get out.', bots: 1, size: 25, radius: 2600, food: 0.6, mind: 'coil' },
  swarm:  { title: 'Swarm', info: 'Eight hunters, all on you.', bots: 8, size: 40, radius: 2400, food: 1.4, mind: 'pro' },
  farm:   { title: 'Free farm', info: 'No bots, lots of food. Also the room for playing against mates.', bots: 0, size: 10, radius: 3000, food: 3.5, mind: 'forage' },
};
const settings = { mode: 'dome', level: 5, auto: true, locked: false, label: 'iOS 27', bots: {}, size: {} };
const BASE = { ping: 315, steer: 64.7, steerMed: 66, steerSd: 5.2, touch: 13, touchPeak: 16 };   // his own 2.0.2 sessions, December 2026
let history = [];
history = saved.history || []; Object.assign(settings, saved.settings || {});
let saveT = 0; const save = () => { if (DATA && !saveT) saveT = setTimeout(() => { saveT = 0; fs.writeFile(DATA, JSON.stringify({ key: KEY, history, settings, brain: { ...brain, reader, judge } }), () => {}); }, 2000); };

// ---------------------------------------------------------------- world
const rooms = new Map(); let connCount = 0;
const NAMES = ['Vex', 'Mamba', 'Orbit', 'Razor', 'Ghost', 'Ember', 'Kuavo', 'Nova', 'Frost', 'Bliss', 'Zilla', 'Drum', 'Onyx', 'Hex', 'Sable', 'Pyro', 'Lynx', 'Echo', 'Rook', 'Fang'];

// weights found by self-play; see train.mjs
const PRO = /*PRO*/{"look": 18.709, "crash": 127.198, "goal": 10.407, "cut": 103.422, "tight": 2.335, "margin": 3.348, "fear": 1.759, "rush": 6.776, "lead": 71.892, "leadD": 0.648, "level": 64.259, "cross": 73.596, "wide": 146.638, "front": 0.562, "swap": 0.228, "player": 0.3}/*ENDPRO*/;
const WILD = {"look": 14.771, "crash": 89.152, "goal": 8.502, "cut": 89.957, "tight": 2.649, "margin": 4.038, "fear": 0.617, "rush": 10.79, "lead": 72.968, "leadD": 0.577, "level": 36.641, "cross": 80.666, "wide": 144.976, "front": 0.48, "swap": 0.355, "player": 0.3};   // the aggressive style; every bot is its own mix of the two
const mix = (t, player) => { const g = {}; for (const k in PRO) g[k] = PRO[k] + (WILD[k] - PRO[k]) * t; g.player = player; return g; };
// ---- reading opponents: guesses how hard a snake will turn over the next 0.29 s, and corrects itself after every such
// moment, for players and bots separately. All inputs flip sign with left and right, so it can never favour a side.
const LOOK = 36;   // game steps between "look" and "see what really happened"
class Reader {
  constructor(d) { this.w = d?.w?.length === 2 && d.w.every(a => a.length === 8 && a.every(Number.isFinite)) ? d.w.map(a => [...a]) : [[1, 0, 0, 0, 0, 0, 0, 0], [1, 0, 0, 0, 0, 0, 0, 0]]; this.n = d?.n || [0, 0]; this.err = d?.err || [.1, .1]; this.naive = d?.naive || [.1, .1]; }
  look(w, o, near) {         // what can be seen right now
    const m = o.rate * LOOK, want = clamp(adiff(o.wang, o.ang) / m, -1, 1), cx = Math.cos(o.ang), cy = Math.sin(o.ang), r = 14.5 * o.sc, px = o.x + cx * (r + 45), py = o.y + cy * (r + 45);
    const gl = w.gap(px + cy * 45, py - cx * 45, o, 70), gr = w.gap(px - cy * 45, py + cx * 45, o, 70), dc = Math.hypot(o.x - w.grd, o.y - w.grd), wall = clamp((dc - w.radius + 500) / 500, 0, 1) * Math.sin(adiff(Math.atan2(w.grd - o.y, w.grd - o.x), o.ang));
    let h = null, hd = 620; for (const q of near || w.snakes.values()) { if (q === o || q.dead) continue; const d = Math.hypot(q.x - o.x, q.y - o.y); if (d < hd) { hd = d; h = q; } }
    const b = h ? Math.sin(adiff(Math.atan2(h.y - o.y, h.x - o.x), o.ang)) * (1 - hd / 620) : 0;
    return [want, want * Math.abs(want), clamp(o.turned || 0, -1, 1), wall, (gr - gl) / 70, b, o.boost ? b : 0, o.boost ? want : 0];
  }
  guess(o, f) { const w = this.w[o.client ? 0 : 1]; let v = 0; for (let i = 0; i < 8; i++) v += w[i] * f[i]; return clamp(v, -1, 1); }
  learn(o, f, real) {        // one step towards what really happened
    const k = o.client ? 0 : 1, e = real - this.guess(o, f), lr = Math.max(.0015, .03 / (1 + this.n[k] / 400)), w = this.w[k]; for (let i = 0; i < 8; i++) w[i] = clamp(w[i] + lr * e * f[i], -3, 3);
    this.n[k]++; this.err[k] += (Math.abs(e) - this.err[k]) * .002; this.naive[k] += (Math.abs(real - f[0]) - this.naive[k]) * .002;
  }
}
const reader = new Reader(saved.brain?.reader);

// ---- judging moves: a small neural network that looks at a move a bot is about to make and says how likely it is to die and
// how likely to get a kill in the next seconds. It learns from every move: 2.5 s later it is told what really came of it.
const NI = 20, NH = 20;
class Judge {
  constructor(d) {
    const n = NI * NH + NH + NH * 2 + 2, ok = d && Array.isArray(d.w) && d.w.length === n && d.w.every(Number.isFinite);
    this.w = Float64Array.from(ok ? d.w : Array.from({ length: n }, (_, i) => i < NI * NH ? (R() - .5) * .5 : i >= n - 2 ? -2.5 : i < NI * NH + NH ? 0 : (R() - .5) * .2)); this.m = new Float64Array(n); this.v = new Float64Array(n); this.h = new Float64Array(NH); this.o = [0, 0]; this.gr = new Float64Array(n);
    this.n = ok && d.n > 0 ? d.n | 0 : 0; this.k = 0; this.q = 0; this.loss = ok && d.loss || [.02, .02];
  }
  toJSON() { return { v: NETV, n: this.n, loss: this.loss, w: Array.from(this.w, v => +v.toFixed(4)) }; }
  run(f) {                   // -> chance of dying, chance of a kill
    const w = this.w, h = this.h, A = NI * NH, B = A + NH, D = B + NH * 2; let a = w[D], b = w[D + 1];
    for (let j = 0; j < NH; j++) { let z = w[A + j]; for (let i = 0, q = j * NI; i < NI; i++) z += w[q + i] * f[i]; z = Math.tanh(z); h[j] = z; a += z * w[B + j]; b += z * w[B + NH + j]; }
    this.o[0] = 1 / (1 + Math.exp(-a)); this.o[1] = 1 / (1 + Math.exp(-b)); return this.o;
  }
  learn(f, die, kill) {
    const o = this.run(f), w = this.w, h = this.h, g = this.gr, A = NI * NH, B = A + NH, D = B + NH * 2, e0 = o[0] - die, e1 = o[1] - kill; this.n++; this.loss[0] += (e0 * e0 - this.loss[0]) * .0005; this.loss[1] += (e1 * e1 - this.loss[1]) * .0005;
    g[D] += e0; g[D + 1] += e1; for (let j = 0; j < NH; j++) { g[B + j] += e0 * h[j]; g[B + NH + j] += e1 * h[j]; const d = (e0 * w[B + j] + e1 * w[B + NH + j]) * (1 - h[j] * h[j]); g[A + j] += d; for (let i = 0, q = j * NI; i < NI; i++) g[q + i] += d * f[i]; }
    if (++this.q < 32) return; this.q = 0; this.k++;
    if (this.k % 256 === 0) { if (!(this.loss[0] < .06 && this.loss[1] < .06) || !Number.isFinite(w[D])) { console.log('move judge went wrong, back to the last good one'); w.set(this.good || new Judge(NET).w); m.fill(0); v.fill(0); this.k = 0; g.fill(0); this.loss = [.02, .02]; return; } this.good = w.slice(); } const lr = Math.max(+process.env.NLR || .0008, .004 / (1 + this.n / 60000)), c1 = 1 - Math.pow(.9, this.k), c2 = 1 - Math.pow(.999, this.k), m = this.m, v = this.v;
    for (let i = 0; i < w.length; i++) { const x = g[i] / 32; g[i] = 0; m[i] = m[i] * .9 + x * .1; v[i] = v[i] * .999 + x * x * .001; w[i] -= lr * (m[i] / c1) / (Math.sqrt(v[i] / c2) + 1e-7); }
  }
}
const NET = /*NET*/{"n":7300000,"w":[0.4042,0.2615,0.7541,-0.1624,-0.9687,-0.1465,1.0223,-0.3582,-0.3179,2.2684,-1.2186,-0.2461,0.8124,0.1855,0.2592,-0.2734,-0.0206,-0.8342,-0.3282,0.2069,-0.4422,0.2293,0.1854,0.3846,-1.2823,1.4839,0.2439,0.3921,0.9021,3.4318,0.3449,0.0144,3.2681,-0.4451,0.5181,0.2645,0.0777,-0.271,0.1331,-0.3406,0.7248,0.3571,-0.0303,-0.0228,-0.5835,-0.2794,0.1859,-0.7525,-1.4943,1.5288,-0.7479,0.0319,0.2283,-1.4991,0.2125,0.82,0.3032,-0.3032,-0.5237,0.2312,0.6546,0.1976,-0.784,-0.1173,0.8816,-0.2648,-0.5072,0.2792,0.3074,-0.4705,0.6127,-2.0336,-0.3716,0.3035,-0.0972,-0.6385,-0.0171,-0.921,-0.3819,-0.7122,0.1517,0.7447,0.826,-0.4974,0.3148,0.7271,-0.1007,-0.7194,-0.5394,1.0006,-0.223,0.5514,-0.1071,0.0167,0.0356,0.7629,-0.2348,-0.9732,-0.0237,0.275,-0.0773,0.2449,-0.2077,-0.2403,-4.5889,0.1977,-1.157,-1.0104,-1.2815,0.1468,-0.0394,-0.1211,-0.4211,0.2453,0.0361,0.6486,0.4851,1.4846,0.6328,0.5325,-0.0336,-0.3954,-0.1747,0.3165,0.2304,0.2387,0.2237,0.7581,0.9304,-0.7846,0.2629,-0.2224,-0.1203,0.2177,-0.6133,-0.4024,0.0622,-0.4674,-0.4783,-0.0689,3.2438,-0.5629,-1.2188,1.243,0.5451,-0.3609,0.3072,-0.115,0.1393,0.2133,0.1232,0.1742,-0.2838,-0.1653,0.0918,-0.882,-0.0151,-0.3129,0.0018,0.2059,-3.3142,0.1137,1.4805,-0.4256,0.8845,0.2474,0.9428,-0.2024,-0.1327,-0.2451,-0.4634,0.1475,0.0938,0.1013,-0.1071,-0.502,-0.2056,-1.534,0.029,-0.3814,-0.0344,0.6214,0.4381,0.0141,0.0797,0.3538,0.1242,-1.0694,-1.6028,0.6695,-0.3769,0.0386,-0.4923,1.8119,-0.4424,0.3639,0.1572,-0.7943,-0.3216,0.5388,-0.7086,0.6462,-0.1424,-0.3287,-0.0127,0.4954,-1.3186,0.8667,0.293,-1.2214,0.2216,0.2436,-0.1073,0.0173,-0.1968,-0.191,0.1828,0.3563,0.3891,-0.3519,0.1296,-1.6082,0.3439,-0.1577,-0.7532,-0.5529,0.9042,-0.7135,-0.8983,1.4452,-0.6215,-0.4914,-0.2053,-0.1718,-0.0305,0.0247,0.0521,-0.3694,0.3596,0.5086,0.1537,0.4445,0.2657,-0.1097,-0.2836,-0.0187,-0.3331,-0.5155,-0.6296,0.4688,0.3809,-0.0345,-0.3851,-0.1235,-0.2109,0.3568,0.3289,-0.0636,0.2882,0.5744,0.5891,0.3881,0.038,-0.2853,0.0438,0.7007,0.3921,-0.7344,-0.356,1.728,-0.7614,-0.585,0.1232,1.2945,0.2219,0.0386,-0.1196,-1.508,-0.454,0.12,-0.1561,-0.1956,-0.0234,0.2586,0.0329,-0.0859,-0.0654,0.3235,-0.0683,-0.6763,0.0485,-0.2132,0.4708,-0.0012,0.1944,-0.2788,-0.1336,-0.2359,0.194,-0.2715,0.5631,3.3282,-0.9959,0.0592,-0.3625,0.4607,-0.4751,1.3845,1.4747,-1.503,0.9643,0.022,-0.157,-0.3677,-0.4661,-0.1981,-0.0507,-0.1371,-0.0466,-1.126,-0.4773,-0.2989,-0.0858,0.5328,-0.1907,0.289,0.0685,0.3956,0.5902,-0.9116,-0.2147,0.1777,-0.1096,-0.0308,-0.3196,-0.2287,0.1554,-0.11,0.0934,0.1427,1.1763,-0.1959,-0.0595,0.3686,-2.3986,0.0195,-0.7295,-0.1573,-0.3274,0.8225,0.051,0.1286,0.3504,0.0172,0.6861,0.6395,-0.8691,0.1503,0.7541,0.2728,-0.2106,0.2611,-0.6313,-0.3001,-1.6185,1.4295,-0.8298,-0.2027,-0.2001,-0.8568,0.0687,-2.595,0.1349,0.6518,0.866,0.385,-0.2115,0.8961,0.1598,0.0191,0.0407,0.3604,0.2162,0.0137,-0.47,0.0089,-0.5159,-0.3622,-0.4744,0.4282,-0.2431,0.117,-0.0908,0.0577,-0.0677,0.5994,0.1803,0.0657,-0.0983,0.1827,-0.6063,-0.083,-0.4377,-0.0827,-0.2027,-0.0888,0.1288,-0.1221,-0.1476,-0.6388,0.8565,-1.1341,-0.1235,-0.7593,0.209,1.1215,0.1873,-0.4754,0.3483,0.101,-0.3073,0.5015,-0.0817,-0.4339,0.0441,0.4057,-0.0387,-1.2201,0.9791,-0.1797,0.4762,-0.8724,0.0066,-0.4271,-0.0215,0.4808,0.0074,-0.7794,0.6129,-0.0085,-0.3832,-1.6005,-0.3495,0.0952,-0.0413,-0.4545,0.0662,0.2803,0.1675,-0.3056,0.1704,-0.2693,-0.0173,-0.315,-0.0083,0.5741,0.0463,-0.3845,-0.1016,-0.0307,-2.1139,-2.7343]}/*ENDNET*/, NETV = /*NETV*/2/*ENDNETV*/;      // trained by self-play before release (net.mjs); from there it goes on by itself
const judge = new Judge(saved.brain?.judge?.v === NETV ? saved.brain.judge : NET);
if (saved.brain?.judge?.n > judge.n) judge.n = saved.brain.judge.n;
const SEE = 2500, FADE = 1100;             // how long after a move its result still counts, and how fast that fades (ms)
function remember(b, T, f) { (b.mem ||= []).push({ T, f }); while (b.mem.length && T - b.mem[0].T > SEE) { const e = b.mem.shift(); judge.learn(e.f, 0, credit(b, e.T)); } }
const credit = (b, t) => { let v = 0; for (const k of b.won || []) if (k >= t && k - t < SEE) v = Math.max(v, Math.exp((t - k) / FADE)); return v; };
function forget(b, T) { for (const e of b.mem || []) judge.learn(e.f, Math.exp((e.T - T) / FADE), credit(b, e.T)); b.mem = []; }      // it died: every move of the last seconds had a part in it

// What the bots have been through, for the control page.
class Brain {
  constructor(d) { for (const k of ['lives', 'practice', 'kills', 'human']) this[k] = d && d[k] > 0 ? d[k] | 0 : 0; }
  give(b, player) { b.g = { ...START, player }; for (const k of ['cut', 'goal', 'rush', 'cross', 'level', 'wide']) b.g[k] *= .75 + R() * .5; }      // same skill, its own style
  lived(s, practice) { this.lives++; if (practice) this.practice++; this.kills += s.kills; this.human += s.bot.human || 0; if (this.lives % 50 === 0) save(); }
}
const START = /*START*/{"look":19.464,"crash":129.675,"goal":8.077,"cut":87.604,"tight":2.067,"margin":2.6,"fear":1.788,"rush":7.906,"lead":87.794,"leadD":0.628,"level":53.644,"cross":65.874,"wide":138.932,"front":0.814,"swap":0.252,"read":0.857,"split":4.528,"net":4000}/*ENDSTART*/;
const brain = new Brain(saved.brain);
class Snake {
  constructor(id, nick, skin) { this.id = id; this.nick = nick; this.skin = skin; this.acc = 255; this.cusk = null; this.bot = null; this.client = null;
    this.x = this.y = this.ang = this.wang = 0; this.dir = 0; this.accel = 0; this.boost = false; this.fam = 0; this.sct = 2; this.px = []; this.py = []; this.chl = 0;
    this.dead = false; this.kills = 0; this.lastDrop = 0; this.iang = 0; this.turnV = 0; this.famV = 0; this.k = 1; this.born = now(); this.scale(); }
  scale() { this.sc = Math.min(6, 1 + (this.sct - 2) / 106); this.scang = 0.13 + 0.87 * Math.pow((7 - this.sc) / 6, 2); this.ssp = C.nsp1 + C.nsp2 * this.sc; this.speed(); }
  speed() { this.sp = this.ssp + (C.nsp3 - this.ssp) * this.accel; this.spang = Math.min(1, this.sp / C.spangdv); }
  get rate() { return C.mamu * this.scang * this.spang * this.k; }              // radians per 8 ms
  // the only controls there are, for players and bots alike: 0-250 = direction in 251 steps, 253 = boost on, 254 = boost off
  command(c) { if (c <= 250) this.steer(c * TAU / 251); else if (c === 253) this.boost = true; else if (c === 254) this.boost = false; }
  steer(a) { a = wrap(a); this.wang = a; const d = adiff(a, this.ang); this.dir = Math.abs(d) < 1e-5 ? 0 : d < 0 ? 1 : 2; this.turnV++; }
}

class World {
  constructor(mode) { this.mode = mode; this.cfg = MODES[mode]; this.snakes = new Map(); this.clients = new Set(); this.food = new Map(); this.sec = new Map(); this.radius = this.cfg.radius; this.ss = this.cfg.dome ? BD.sector : C.sector; this.k = this.cfg.dome ? BD.k : 1; this.keepN = 0; this.grd = Math.round(this.radius / .98); this.sectors = Math.ceil(this.grd * 2 / this.ss); this.nid = 1 + (R() * 4000 | 0);
    this.t = 0; this.grid = new Map(); this.level = settings.level; this.respawn = []; this.target = null; this.auto = settings.auto; this.lastPlayer = now(); if (this.cfg.dome) this.ring(); this.fillFood(true); }
  get bots() { return settings.bots[this.mode] ?? this.cfg.bots; }
  get size() { return settings.size[this.mode] ?? this.cfg.size; }
  id() { do { this.nid = this.nid % 65000 + 1; } while (this.snakes.has(this.nid)); return this.nid; }
  inside(x, y, m = 0) { return Math.hypot(x - this.grd, y - this.grd) < this.radius - m; }
  // ---- food: position is sector + 1/256 steps, which is also its id
  addFood(x, y, sz, cv, how) {
    const sx = Math.floor(x / this.ss), sy = Math.floor(y / this.ss); if (sx < 0 || sy < 0 || sx > 255 || sy > 255) return null;
    const rx = Math.min(255, (x - sx * this.ss) * 256 / this.ss | 0), ry = Math.min(255, (y - sy * this.ss) * 256 / this.ss | 0), id = sx * 16777216 + sy * 65536 + rx * 256 + ry;
    if (this.food.has(id)) return null;
    const f = { id, sx, sy, rx, ry, x: (sx + rx / 256) * this.ss, y: (sy + ry / 256) * this.ss, sz: clamp(sz * 5 | 0, 5, 255), cv: cv % 9, target: false };
    this.food.set(id, f); const k = sx * 256 + sy; let s = this.sec.get(k); if (!s) this.sec.set(k, s = new Set()); s.add(f);
    if (how) for (const c of this.clients) if (c.secs.has(k)) c.q([how, sx, sy, rx, ry, f.cv, f.sz]);
    return f;
  }
  // The Dome's green ring: free to cross going in; once you are in, the middle of your head crossing it kills. (On the real one,
  // snakes that were in got as far out as 1794 and lived; nobody passed 1800.)
  get ringR() { return this.cfg.dome ? this.radius * BD.ring / BD.radius : 0; }
  ring() { const q = this.ringR, n = Math.round(TAU * q / 20); for (let i = 0; i < n; i++) { const a = i / n * TAU, f = this.addFood(this.grd + Math.cos(a) * q, this.grd + Math.sin(a) * q, 5, 3); if (f) { f.keep = true; this.keepN++; } } }
  sign() {
    const L = { S: [[1, 0, .2, 0, 0, .14, 0, .37, .16, .5, .84, .5, 1, .63, 1, .86, .8, 1, 0, 1]], E: [[1, 0, 0, 0, 0, 1, 1, 1], [.22, .5, .8, .5]], R: [[0, 1, 0, 0, .8, 0, 1, .14, 1, .37, .82, .5, .2, .5], [.5, .62, 1, 1]], V: [[0, 0, .5, 1, 1, 0]], U: [[0, 0, 0, .84, .2, 1, .8, 1, 1, .84, 1, 0]], N: [[0, 1, 0, 0, 1, 1, 1, 0]],
      B: [[0, 0, .78, 0, .96, .13, .96, .37, .8, .5, .2, .5], [0, .14, 0, 1, .8, 1, 1, .86, 1, .63, .9, .55]], Y: [[0, 0, .5, .5, 1, 0], [.5, .64, .5, 1]], X: [[0, 0, 1, 1], [1, 0, -.34, 1.34, 8.5, 1.34]], T: [[0, 0, 1, 0], [.5, .15, .5, 1]], D: [[0, 0, .74, 0, 1, .2, 1, .8, .74, 1, 0, 1, 0, .14]] };
    const put = (t, x, y, w, h, gap, cv) => { for (const c of t) { if (c === ' ') { x += w * .72; continue; } for (const q of L[c]) { let lx, ly; for (let i = 0; i < q.length; i += 2) { const px = x + q[i] * w, py = y + q[i + 1] * h; if (i) { const d = Math.hypot(px - lx, py - ly), n = Math.max(1, Math.round(d / 15.5)); for (let k = i > 2 ? 1 : 0; k <= n; k++) { const f = this.addFood(this.grd + lx + (px - lx) * k / n, this.grd + ly + (py - ly) * k / n, 5.2, cv); if (f) { f.keep = true; this.signN++; this.keepN++; } } } lx = px; ly = py; } } x += w + gap; } };
    for (const f of [...this.food.values()]) if (!f.keep && this.onSign(f.x, f.y)) this.delFood(f); this.signN = 0;
    put('SERVER RUN', -658, -300, 96, 196, 48, 4); put('BY', -658, 20, 96, 196, 48, 4); put('XENTED', -310, 20, 118, 210, 52, 7);
  }
  onSign(x, y) { return this.signN >= 0 && Math.abs(x - this.grd) < 760 && Math.abs(y - this.grd) < 370; }
  delFood(f, eater) {
    this.food.delete(f.id); const k = f.sx * 256 + f.sy; this.sec.get(k)?.delete(f);
    for (const c of this.clients) if (c.secs.has(k)) c.q(eater ? [0x3c, f.sx, f.sy, f.rx, f.ry, eater.id >> 8, eater.id & 255] : [0x63, f.sx, f.sy, f.rx, f.ry]);
  }
  fillFood(first) {
    const want = this.cfg.food * Math.PI * this.radius ** 2 / C.sector ** 2 | 0;
    for (let n = first ? want : Math.min(12, want - this.food.size + this.keepN); n > 0; n--) { const a = R() * TAU, r = Math.sqrt(R()) * (this.radius - 60), x = this.grd + Math.cos(a) * r, y = this.grd + Math.sin(a) * r; if (!this.onSign(x, y)) this.addFood(x, y, this.cfg.dome ? 4.8 + 1.4 * R() ** 6 : 4 + 5 * R() ** 2.5, R() * 9 | 0, first ? 0 : 0x66); }
    if (this.cfg.dome && !first) { let n = this.food.size - this.keepN - BD.food; if (n > 0) for (const f of this.food.values()) { if (f.keep) continue; this.delFood(f); if (--n <= 0) break; } }      // oldest leftovers go first
  }
  // ---- snakes
  build(s, x, y, a, len) {      // body laid out behind the head; it bends inwards instead of crossing the border
    const X = [x], Y = [y]; let h = a + Math.PI, cx = x, cy = y; const side = R() < .5 ? 1 : -1;
    for (let i = 1; i < len; i++) { for (let k = 0; k < 9 && !this.inside(cx + Math.cos(h) * 150, cy + Math.sin(h) * 150, 60); k++) h += .34 * side; cx += Math.cos(h) * C.msl; cy += Math.sin(h) * C.msl; X.push(cx); Y.push(cy); }
    s.px = X.reverse(); s.py = Y.reverse();
    this.place(s, x, y, a, len);
  }
  place(s, x, y, a, len) { s.x = x; s.y = y; s.ang = s.wang = wrap(a); s.dir = 0; s.sct = len; s.iang = Math.round(s.ang / A16) & 65535; s.scale(); s.k = this.k; if (this.cfg.dome) s.fam = Math.max(0, BD.grown - len); this.snakes.set(s.id, s); }
  clearSpot(margin, near) {
    for (let k = 0; k < 60; k++) { const a = R() * TAU, r = near ? near.r0 + R() * (near.r1 - near.r0) : Math.sqrt(R()) * (this.radius - 500), x = (near ? near.x : this.grd) + Math.cos(a) * r, y = (near ? near.y : this.grd) + Math.sin(a) * r;
      if (!this.inside(x, y, 350)) continue; if (this.nearest(x, y, null, margin) >= margin) return [x, y]; }
    return [this.grd + (R() - .5) * 300, this.grd + (R() - .5) * 300];
  }
  edge() {                      // one of the 62 start spots, the emptiest of a few picked at random
    let b = null, bd = -1; const r = this.radius * BD.start / BD.radius; for (let n = 0; n < 8; n++) { const a = (R() * BD.spots | 0) / BD.spots * TAU, x = this.grd + Math.cos(a) * r, y = this.grd + Math.sin(a) * r, d = this.nearest(x, y, null, 900); if (d > bd) { bd = d; b = [x, y]; } } return b; }
  nearest(x, y, skip, max) { let b = max; for (const s of this.snakes.values()) if (s !== skip && !s.dead) for (let i = 0; i < s.px.length; i += 2) { const d = Math.hypot(s.px[i] - x, s.py[i] - y); if (d < b) b = d; } return b; }
  spawnPlayer(c) {
    const s = new Snake(this.id(), c.nick, c.skin); s.acc = c.acc; s.cusk = c.cusk; s.client = c; c.snake = s;
    const [x, y] = this.mode === 'lab' || this.mode === 'escape' ? [this.grd + (R() - .5) * 200, this.grd + (R() - .5) * 200] : this.clearSpot(500);
    if (this.cfg.dome) { const [ex, ey] = this.edge(); this.build(s, ex, ey, Math.atan2(this.grd - ey, this.grd - ex), clamp(this.size | 0, 2, 420)); } else this.build(s, x, y, R() * TAU, clamp(this.size | 0, 2, 420)); this.clients.add(c);
    if (this.mode === 'escape') this.coilUp(s);
    if (this.mode === 'lab') this.nextTarget(s);
    return s;
  }
  coilUp(p) {                  // open ring around the player: the gap between its head and its tail is the way out
    for (const b of [...this.snakes.values()]) if (b.bot) this.remove(b, 0);
    this.respawn = []; const L = this.level, ring = clamp(330 + p.sct * 1.2 - L * 6, 280, 520), cover = 0.72 + 0.022 * L, n = Math.max(20, Math.round(TAU * ring * cover / C.msl)), b = this.newBot('coil', ring);
    const step = C.msl / ring, d = R() < .5 ? 1 : -1, a0 = R() * TAU; b.px = []; b.py = [];
    for (let i = 0; i < n; i++) { b.px.push(p.x + Math.cos(a0 + d * step * i) * ring); b.py.push(p.y + Math.sin(a0 + d * step * i) * ring); }
    b.bot.cx = p.x; b.bot.cy = p.y; b.bot.ring = ring; b.bot.side = d; b.bot.coiled = true; b.bot.escaped = 0;
    this.place(b, b.px[n - 1], b.py[n - 1], Math.atan2(b.py[n - 1] - b.py[n - 2], b.px[n - 1] - b.px[n - 2]), n);
  }
  newBot(mind) {
    const L = this.level, s = new Snake(this.id(), 'Xented Bot', 1 + (R() * 20 | 0));
    s.bot = { mind, next: 0, goal: R() * TAU, wander: R() * TAU, side: R() < .5 ? 1 : -1, aggr: 0, noise: 0, until: 0, food: null, foodT: 0 }; if (mind === 'pro') { if (this.practice && R() < .3) { s.bot.g = mix(R(), .3); s.bot.skill = 5 + R() * 2.5; } else brain.give(s.bot, this.mode === 'duel' || this.mode === 'swarm' ? .97 : .3); }
    return s;
  }
  spawnBot() {
    const m = this.cfg.mind === 'mix' ? (R() < .06 + this.level * .05 ? 'pro' : R() < .1 + this.level * .02 ? 'coil' : 'forage') : this.cfg.mind, s = this.newBot(m);
    const pl = [...this.snakes.values()].filter(q => q.client && !q.dead), p = pl[R() * pl.length | 0];
    const len = this.mode === 'arena' ? 8 + (R() ** 2 * 110 | 0) + (m === 'coil' ? 60 : 0) : this.mode === 'duel' ? (p ? p.sct : this.size) : clamp(this.size * (.6 + R() * .8) | 0, 5, 300);
    if (this.cfg.dome) { const [x, y] = this.edge(); this.build(s, x, y, Math.atan2(this.grd - y, this.grd - x), clamp(this.size | 0, 2, 420)); return; }
    const [x, y] = this.clearSpot(420, p && this.mode !== 'arena' ? { x: p.x, y: p.y, r0: 700, r1: 1300 } : null); this.build(s, x, y, p ? Math.atan2(p.y - y, p.x - x) + (R() - .5) : R() * TAU, len);
  }
  remove(s, how) {             // how: 1 = died, 0 = just gone
    s.dead = true; this.snakes.delete(s.id);
    for (const c of this.clients) if (c.seen.has(s.id)) { c.seen.delete(s.id); c.q([0x73, s.id >> 8, s.id & 255, how]); }
  }
  kill(s, by) {
    if (s.dead) return; this.remove(s, 1); if (by && by.bot && s.client) by.bot.human = (by.bot.human || 0) + 1; if (s.bot) { forget(s.bot, now()); brain.lived(s, this.practice); } if (by && by !== s && by.bot) { (by.bot.won ||= []).push(now()); if (by.bot.won.length > 6) by.bot.won.shift(); }
    if (this.cfg.dome) { const n = s.px.length - 1, m = Math.min(420, Math.round(n * BD.big)), w = 14.5 * s.sc * 1.3; for (let i = 0; i < m; i++) { const u = (i + R()) / m * n, k = Math.min(n - 1, u | 0), t = u - k; this.addFood(s.px[k] + (s.px[k + 1] - s.px[k]) * t + (R() - .5) * w, s.py[k] + (s.py[k + 1] - s.py[k]) * t + (R() - .5) * w, 13.6, s.skin, 0x62); } }
    else if (this.mode !== 'lab') { const st = Math.max(1, Math.floor(s.px.length / 60)); for (let i = 0; i < s.px.length; i += st) this.addFood(s.px[i] + (R() - .5) * 30, s.py[i] + (R() - .5) * 30, 13.6, s.skin, 0x62); }
    if (by && by !== s) { by.kills++; if (by.client) { by.client.kills++; if (this.auto) this.level = clamp(this.level + .5, 1, 10); } }
    if (s.client) { if (this.auto && by) this.level = clamp(this.level - .75, 1, 10); s.client.died(s, by); } else this.respawn.push(now() + (this.mode === 'duel' ? 2500 : this.cfg.dome ? 500 + R() * 900 : 1200 + R() * 1500));
  }
  nextTarget(s) {              // movement lab: next gate is always a real turn away
    if (this.target) { this.delFood(this.target); this.target = null; }
    for (let k = 0; k < 40 && !this.target; k++) { const off = (.7 + R() * 1.5) * (R() < .5 ? -1 : 1), d = 330 + R() * 260, a = s.ang + off, x = s.x + Math.cos(a) * d, y = s.y + Math.sin(a) * d;
      if (!this.inside(x, y, 260) && k < 39) continue; const f = this.addFood(this.inside(x, y, 100) ? x : this.grd, this.inside(x, y, 100) ? y : this.grd, 34, 2 + (R() * 6 | 0), 0x62); if (!f) continue; f.target = true; this.target = f;
      // best possible time: turn at the full rate for this size, then straight, no boost
      const r = s.ssp / 4 / (C.mamu * s.scang * Math.min(1, s.ssp / C.spangdv)), turn = Math.abs(off) * r, spd = s.ssp / 4 / 8; s.client.tgt = { at: now(), ideal: (turn + Math.max(0, d - r * Math.sin(Math.min(Math.abs(off), 1.57)) - 40)) / spd }; }
  }
  // ---- one 8 ms step
  step() {
    this.t++; const T = now();
    for (const s of this.snakes.values()) {
      if (s.dead) continue;
      const div = 1 + .305 * (s.sc - 1), can = s.boost && (s.sct > 2 || s.fam > .05 || this.mode === 'lab');
      if (can && s.accel < 1) { s.accel = Math.min(1, s.accel + (this.cfg.dome ? .016 : .015) / div); s.speed(); } else if (!can && s.accel > 0) { s.accel = Math.max(0, s.accel - (this.cfg.dome ? .021 : .02) / div); s.speed(); }
      if (can && T - s.lastDrop >= (this.cfg.dome ? BD.orb : 150)) { s.lastDrop = this.cfg.dome && T - s.lastDrop < BD.orb + TICK * 2 ? s.lastDrop + BD.orb : T; if (this.mode !== 'lab') { if (this.cfg.dome) { const z = R() < .67 ? 4.8 : 5; s.fam -= BD.cost * z * z * fmlt[Math.min(C.mscps, s.sct)]; this.addFood(s.px[0], s.py[0], z, s.skin, 0x62); } else { s.fam -= .16 * fmlt[Math.min(C.mscps, s.sct)]; if (R() < .8) this.addFood(s.px[0], s.py[0], 3 + R(), s.skin, 0x66); }
        if (s.fam < 0) { if (s.sct <= 2) s.fam = 0; else { s.fam += .999999; s.sct--; s.px.shift(); s.py.shift(); s.scale(); this.tell(s, [0x72, s.id >> 8, s.id & 255, ...u24(frac(s.fam) * 16777215)]); } } s.famV++; } }
      const m = s.rate; let turned = 0;
      if (s.dir) { const before = s.ang; s.ang = wrap(s.ang + (s.dir === 1 ? -m : m)); const v = adiff(s.wang, s.ang); if (s.dir === 1 ? v > 0 : v < 0) { s.ang = s.wang; s.dir = 0; } turned = adiff(s.ang, before); } else s.ang = s.wang;
      const csp = Math.min(C.msl, s.sp / 4 * s.k); s.x += Math.cos(s.ang) * csp; s.y += Math.sin(s.ang) * csp; s.chl += csp / C.msl;
      if (s.client) s.client.track(s, turned, csp, m);
      if (s.chl >= 1) this.point(s);
    }
    if (this.t % 4 === 0) this.regrid();
    if (this.t % 2 === 0) { this.collide(); this.eat(); }
    if (this.t % 4 === 1) this.think(T);
    if (this.t % 4 === 2) this.watch();
    if (this.t % 25 === 0 && this.mode !== 'lab') this.fillFood();
    if (this.t % 12 === 0) this.populate(T);
  }
  tell(s, b) { for (const c of this.clients) if (c.seen.has(s.id)) c.q(b); }
  point(s) {                   // a body point every 42 units, sent as one exact 16-bit direction
    const n = s.px.length, lx = s.px[n - 1], ly = s.py[n - 1]; s.chl -= 1; if (s.chl > .5) s.chl = 0;
    s.iang = Math.round(wrap(Math.atan2(s.y - ly, s.x - lx)) / A16) & 65535; let x = lx + Math.cos(s.iang * A16) * C.msl, y = ly + Math.sin(s.iang * A16) * C.msl;
    const grow = s.fam >= 1; if (grow) { s.fam -= 1; s.sct++; } else { s.px.shift(); s.py.shift(); }
    s.pn = (s.pn || 0) + 1; const abs = s.pn % 60 === 0; if (abs) { x = Math.round(x); y = Math.round(y); }
    s.px.push(x); s.py.push(y); const k = s.px.length - 3;
    if (k >= 1) { let ax = s.px[k], ay = s.py[k], q = 0, mv = 0; for (let i = k - 1; i >= 0; i--) { if (++q <= 4) mv = C.cst * q / 4; ax = s.px[i] += (ax - s.px[i]) * mv; ay = s.py[i] += (ay - s.py[i]) * mv; } }
    s.x = x + Math.cos(s.ang) * s.chl * C.msl; s.y = y + Math.sin(s.ang) * s.chl * C.msl; if (grow) s.scale();
    const a = [s.iang >> 8, s.iang & 255], id = [s.id >> 8, s.id & 255], f = grow ? u24(frac(s.fam) * 16777215) : [], p = abs ? [x >> 8, x & 255, y >> 8, y & 255] : [];
    for (const c of this.clients) if (c.seen.has(s.id)) { const own = c.snake === s; c.q([abs ? (grow ? 0x2b : 0x3d) : own ? (grow ? 0x4e : 0x47) : (grow ? 0x6e : 0x67), ...(own ? [] : id), ...a, ...p, ...f]); }
  }
  watch() {
    const all = [...this.snakes.values()].filter(s => !s.dead); if (all.length < 2) return;
    for (const s of all) { if ((this.t + s.id * 4) % LOOK >= 4) continue; const real = s.seen ? clamp(adiff(s.ang, s.seen.a) / s.seen.m, -1, 1) : 0; if (s.seen && this.t - s.seen.t === LOOK) reader.learn(s, s.seen.f, real); s.turned = real; s.seen = { a: s.ang, m: s.rate * LOOK, t: this.t, f: reader.look(this, s, all) }; }
  }
  regrid() {                   // body segments in 130-unit cells, for crashes and for the bots' eyes
    const g = this.grid; g.clear();
    for (const s of this.snakes.values()) { const n = s.px.length; for (let i = 1; i <= n; i++) { const x1 = s.px[i - 1], y1 = s.py[i - 1], x2 = i < n ? s.px[i] : s.x, y2 = i < n ? s.py[i] : s.y, k = ((x1 + x2) / 260 | 0) * 1000 + ((y1 + y2) / 260 | 0); let l = g.get(k); if (!l) g.set(k, l = []); l.push(s, x1, y1, x2, y2); } }
  }
  gap(x, y, me, reach) {       // free space from a point to the edge of the closest other body
    let b = reach; const cx = x / 130 | 0, cy = y / 130 | 0;
    for (let i = cx - 1; i <= cx + 1; i++) for (let j = cy - 1; j <= cy + 1; j++) { const l = this.grid.get(i * 1000 + j); if (l) for (let q = 0; q < l.length; q += 5) { const o = l[q]; if (o === me || o.dead) continue; const d = seg(x, y, l[q + 1], l[q + 2], l[q + 3], l[q + 4]) - 14.5 * o.sc; if (d < b) { b = d; this.hit = o; } } }
    return b;
  }
  collide() {
    for (const s of [...this.snakes.values()]) { if (s.dead) continue; const r = 14.5 * s.sc, tx = s.x + Math.cos(s.ang) * r, ty = s.y + Math.sin(s.ang) * r;
      if (!this.inside(s.x, s.y, r)) { this.kill(s, null); continue; }      // any part of the head on the border, not just the nose
      if (this.ringR) { const c = Math.hypot(s.x - this.grd, s.y - this.grd); if (s.within) { if (c >= this.ringR) { this.kill(s, null); continue; } } else if (c < this.ringR - 4) s.within = true; }
      if (s.client && s.client.god) continue; if (this.gap(tx, ty, s, 40) < 0) this.kill(s, this.hit); }
  }
  eat() {
    for (const s of this.snakes.values()) { if (s.dead) continue; const q = Math.pow(s.sc, 1.3), m = (.36 * 29 * s.sc + 31) * s.sp / 4.8, x = s.x + Math.cos(s.ang) * m, y = s.y + Math.sin(s.ang) * m, lim = 1600 * q, a = Math.floor((x - 70 * q) / this.ss), b = Math.floor((x + 70 * q) / this.ss), c = Math.floor((y - 70 * q) / this.ss), d = Math.floor((y + 70 * q) / this.ss);
      for (let i = a; i <= b; i++) for (let j = c; j <= d; j++) { const l = this.sec.get(i * 256 + j); if (l) for (const f of l) if (!f.keep && (f.x - x) ** 2 + (f.y - y) ** 2 < lim) {
        if (f.target) { if (!s.client) continue; this.target = null; this.delFood(f, s); s.client.gate(); this.nextTarget(s); continue; }
        this.delFood(f, s); if (this.mode === 'lab') continue; const z = f.sz / 5; s.fam += fmlt[Math.min(C.mscps, s.sct)] * z * z * 25 / 7845; s.famV++; } } }
  }
  populate(T) {
    const bots = [...this.snakes.values()].filter(s => s.bot).length, pl = [...this.snakes.values()].filter(s => s.client && !s.dead); this.respawn = this.respawn.filter(t => t > T);
    if (pl.length && this.mode === 'escape') { const b = [...this.snakes.values()].find(s => s.bot), p = pl[0]; if (!b) { if (!this.respawn.length && this.inside(p.x, p.y, 560)) this.coilUp(p); } else if (!b.bot.escaped && Math.hypot(p.x - b.bot.cx, p.y - b.bot.cy) > b.bot.ring + 190) { b.bot.escaped = T; p.client.escapes++; if (this.auto) this.level = clamp(this.level + .5, 1, 10); } else if (b.bot.escaped && T - b.bot.escaped > 3500 && this.inside(p.x, p.y, 560)) this.coilUp(p); return; }
    if (pl.length && bots + this.respawn.length < this.bots) this.spawnBot();
  }
  // ---- trained brain. Every choice (heading, boost) is driven forward in small steps against bodies and against where the
  // other heads are going. Scored by: staying alive, gaining on the spot ahead of the target, laying its own body across a
  // rival's nose just before they get there, and how tight it squeezes past bodies. The weights come from self-play (train.mjs).
  pro(s, b, T) {
    const g = b.g || PRO, L = clamp((b.skill ?? this.level) / 10, .1, 1), r = 14.5 * s.sc, H = Math.max(5, Math.round(g.look * (.45 + .55 * L))), near = [];
    b.next = T + 55 + 170 * (1 - L) + R() * 20;
    if (T > b.until) { b.until = T + 900 + R() * 1600; b.side = R() < g.swap ? -b.side : b.side; b.lazy = R() > .3 + .7 * L; b.noise = (R() - .5) * 1.1 * (1 - L) ** 1.5; }
    for (const o of this.snakes.values()) { if (o === s || o.dead) continue; const d = Math.hypot(o.x - s.x, o.y - s.y); if (d < (this.mode === 'duel' ? 4000 : 1100)) near.push({ o, d, x: o.x + Math.cos(o.ang) * 14.5 * o.sc, y: o.y + Math.sin(o.ang) * 14.5 * o.sc, dx: Math.cos(o.ang), dy: Math.sin(o.ang), v: o.sp / 4 * 6, r: 14.5 * o.sc }); }
    near.sort((p, q) => p.d - q.d); if (near.length > 6) near.length = 6;
    if (g.read > 0) for (const e of near) {        // where that head will really be, step by step, not just straight on
      const u = reader.guess(e.o, reader.look(this, e.o, near.map(q => q.o).concat(s))) * g.read, m = e.o.rate * 6; let a = e.o.ang, x = e.x, y = e.y; e.P = [[0, 0, e.dx, e.dy, 0]];
      for (let k = 1; k <= H; k++) { a += m * u * (k <= 6 ? 1 : k <= 11 ? .5 : 0); const c = Math.cos(a), q = Math.sin(a); x += c * e.v; y += q * e.v; const X = x - e.x, Y = y - e.y, n = Math.hypot(X, Y) || 1; e.P.push([X, Y, c, q, n, X / n, Y / n]); } }
    const charge = this.cfg.dome && !s.within;      // still outside the ring: get in first, as everyone does, and only fight what is right there
    let tg = null, best = 1e9; if (!b.lazy) for (const e of near) { if (charge && e.d > 230) continue; const v = e.d * (e.o.client ? 1 - g.player : 1) * (e.o === b.last ? .75 : 1) * (s.within && !e.o.within ? 2.5 : 1) + 160 * Math.abs(adiff(Math.atan2(e.y - s.y, e.x - s.x), s.ang)) * g.front; if (v < best) { best = v; tg = e; } }
    let gx, gy; b.last = tg ? tg.o : null;
    if (tg) { const px = s.x - tg.x, py = s.y - tg.y, sd = Math.sign(px * -tg.dy + py * tg.dx) || b.side, al = px * tg.dx + py * tg.dy, lead = g.lead + tg.d * g.leadD, off = al > g.level ? -g.cross * sd : clamp(tg.d * .3, 30, g.wide) * sd; gx = tg.x + tg.dx * lead - tg.dy * off; gy = tg.y + tg.dy * lead + tg.dx * off; }
    else { if (!charge && (!b.food || T > b.foodT || !this.food.has(b.food.id))) { b.food = null; b.foodT = T + 900; let bv = 0; const cx = s.x / this.ss | 0, cy = s.y / this.ss | 0; for (let i = cx - 2; i <= cx + 2; i++) for (let j = cy - 2; j <= cy + 2; j++) { const l = this.sec.get(i * 256 + j); if (l) for (const f of l) { if (f.target || f.keep) continue; const v = f.sz * f.sz / (Math.hypot(f.x - s.x, f.y - s.y) + 90); if (v > bv) { bv = v; b.food = f; } } } }
      const c = Math.hypot(s.x - this.grd, s.y - this.grd); if (charge || this.cfg.dome && c > this.radius * .4) { gx = this.grd + Math.cos(b.wander) * 300; gy = this.grd + Math.sin(b.wander) * 300; } else if (b.food) { gx = b.food.x; gy = b.food.y; } else { b.wander += (R() - .5) * .6; gx = s.x + Math.cos(b.wander) * 300; gy = s.y + Math.sin(b.wander) * 300; } }
    if (s.within) { const d = Math.hypot(gx - this.grd, gy - this.grd), lim = this.ringR - 110; if (d > lim) { gx = this.grd + (gx - this.grd) / d * lim; gy = this.grd + (gy - this.grd) / d * lim; } }      // no goal is worth touching the ring for
    const ga = Math.atan2(gy - s.y, gx - s.x) + (b.noise || 0), can = s.sct > 3, D0 = Math.hypot(gx - s.x, gy - s.y);
    let F = null, keep = null; const e0 = near[0], te = tg && { al: (s.x - tg.x) * tg.dx + (s.y - tg.y) * tg.dy, la: Math.abs((s.x - tg.x) * -tg.dy + (s.y - tg.y) * tg.dx) };
    const scene = [near.length / 6, e0 ? e0.d / 1100 : 1, near.filter(e => e.d < 320).length / 4, te ? clamp(te.al / 300, -1, 1) : 0, te ? clamp(te.la / 300, 0, 1) : 1, tg ? tg.dx * Math.cos(s.ang) + tg.dy * Math.sin(s.ang) : 0, tg && tg.o.boost ? 1 : 0, this.gap(s.x + Math.cos(s.ang) * r, s.y + Math.sin(s.ang) * r, s, 60) / 60];
    const roll = (cand, fast, then, turnAt) => {
      const v0 = s.sp, v1 = fast ? C.nsp3 : s.ssp; let x = s.x, y = s.y, a = s.ang, v = v0, block = 0, minc = 60, k = 1, dead = 0, end = 60, hd = 400, wi = s.within, rim = 0; const Q = this.ringR;
      for (; k <= H; k++) { v += (v1 - v) * .3; const m = C.mamu * s.scang * Math.min(1, v / C.spangdv) * 6; a += clamp(adiff(turnAt && k > turnAt ? then : cand, a), -m, m); const st = v / 4 * 6, cx = Math.cos(a), cy = Math.sin(a); x += cx * st; y += cy * st; const tx = x + cx * r, ty = y + cy * r;
        if (!this.inside(x, y, r + 14)) { dead = 1; break; } if (Q) { const c = Math.hypot(x - this.grd, y - this.grd); if (wi) { if (c > Q - 3) { dead = 1; break; } if (c > Q - 80) rim = Math.max(rim, ((c - Q + 80) / 77) ** 2); } /* the closer, the worse: there is always a better way out */ else if (c < Q - 12) wi = true; } const c = this.gap(tx, ty, s, 60); end = c; if (c < g.margin) { dead = 1; break; } if (c < minc) minc = c;
        for (const e of near) { if (e.P) { const p = e.P[k], ax = tx - e.x, ay = ty - e.y, al = ax * p[5] + ay * p[6]; if (al > -e.r && al < p[4] + e.r * .6 && Math.abs(ax * -p[6] + ay * p[5]) < e.r + g.margin + g.fear * k) { dead = 1; break; }
            const bx = ax - p[0], by = ay - p[1], hq = Math.abs(bx) + Math.abs(by); if (hq < hd) hd = hq; const bl = bx * p[2] + by * p[3]; if (bl > 0 && Math.abs(bx * -p[3] + by * p[2]) < r * 1.6) { const q = Math.max(0, 1 - bl / e.v / 9) * (bl + p[4] < 620 ? 1 - (bl + p[4]) / 700 : 0); if (q > block) block = q; } continue; }
          const ax = tx - e.x, ay = ty - e.y, al = ax * e.dx + ay * e.dy, la = Math.abs(ax * -e.dy + ay * e.dx), go = e.v * k; if (al > -e.r && al < go + e.r * .6 && la < e.r + g.margin + g.fear * k) { dead = 1; break; } if (al > go && la < r * 1.6) { const w = (al - go) / e.v; const q = Math.max(0, 1 - w / 9) * (al < 620 ? 1 - al / 700 : 0); if (q > block) block = q; } } if (dead) break; }
      const near0 = (D0 - Math.hypot(gx - x, gy - y)) / (H * 21), base = (dead ? -g.crash * (1 - (k - 1) / H) - 60 : 0) + g.goal * near0 + g.cut * block * (b.lazy ? .2 : 1) - g.tight * (1 - minc / 60) - 130 * rim * (.3 + .7 * L) + (fast ? g.rush : 0);
      const f = F = [dead ? (k - 1) / H : 1, dead, minc / 60, end / 60, block, near0, fast ? 1 : 0, (s.sc - 1) / 2, ...scene, hd / 400, Math.abs(adiff(cand, s.ang)) / Math.PI, turnAt ? 1 : 0, clamp(((s.within ? Q : this.radius) - Math.hypot(x - this.grd, y - this.grd)) / 600, 0, 1)];
      if (!(g.net > 0)) return base; const o = judge.run(f); return base + g.net * L * L * (1.2 * o[1] - o[0]);
    };
    let bs = -1e9, pick = s.ang, bo = false; const all = [], tryIt = (c, f) => { const v = roll(c, f); if (g.split) all.push([v, c, f]); if (v > bs) { bs = v; pick = c; bo = f; keep = F; } }; const f0 = can && (s.boost || g.rush > 0);
    tryIt(ga, f0); for (const o of [0, .32, -.32, .7, -.7, 1.2, -1.2, 1.9, -1.9, 2.8, -2.8]) tryIt(s.ang + o, f0);
    if (can) { const v = roll(pick, !bo); if (v > bs) { bs = v; bo = !bo; keep = F; } if (bs < -60) for (const o of [1.2, -1.2, 2.8, -2.8, 0]) tryIt(s.ang + o, !f0); }
    if (g.split) { all.sort((p, q) => q[0] - p[0]); const at = Math.round(g.split); for (let i = 0; i < Math.min(L > .8 ? 5 : 3, all.length); i++) { const [, c, f] = all[i]; for (const c2 of [c + 1, c - 1, c + 2.4, c - 2.4, ga]) { const v = roll(c, f, c2, at) - .01; if (v > bs) { bs = v; pick = c; bo = f; keep = F; } } } }     // and what each of the best ones could be followed by
    if (keep && !b.dumb) remember(b, T, keep); s.steer(pick); s.boost = bo && (L > .25 || R() < .3);
  }
  // ---- bots: pick a heading by driving each choice forward and seeing what it would hit
  think(T) {
    const pl = [...this.snakes.values()].filter(s => s.client && !s.dead);
    for (const s of this.snakes.values()) { const b = s.bot; if (!b || s.dead || T < b.next) continue;
      const w = s.wang, d = s.dir, v = s.turnV, on = s.boost; if (b.mind === 'pro') this.pro(s, b, T); else this.mind(s, b, pl, T);
      const a = s.wang, want = s.boost; s.wang = w; s.dir = d; s.turnV = v; s.boost = on;      // what it would like; it only happens through the commands below
      b.next = Math.max(b.next, T + 50);                                                       // a phone sends at most every 50 ms
      const c = Math.round(wrap(a) / TAU * 251) % 251; if (c !== b.sent) { b.sent = c; s.command(c); } if (want !== on) s.command(want ? 253 : 254); }
  }
  mind(s, b, pl, T) {
    { const L = clamp(this.level / 10, .1, 1); b.next = T + 190 - 145 * L + R() * 30;
      let goal, want = false, p = null, pd = 1e9; for (const q of pl) { const d = Math.hypot(q.x - s.x, q.y - s.y); if (d < pd) { pd = d; p = q; } }
      if (T > b.until) { b.until = T + 4000 + R() * 6000; b.aggr = R() < (this.mode === 'duel' ? .55 + .45 * L : b.mind === 'hunt' ? .25 + .75 * L : b.mind === 'coil' ? .2 + .7 * L : .25 * L * L) ? 1 : 0; b.dash = R() < .1 + 1.1 * L; b.noise = (R() - .5) * (1 - L) * 1.5; if (R() < .4) b.side = -b.side; }
      const see = this.mode === 'duel' ? 9999 : (b.mind === 'hunt' ? 700 : 500) + 900 * L, len = s.sct * C.msl * .78;
      if (b.coiled && !b.escaped && b.cx) {            // squeeze: hold a circle that slowly shrinks
        b.ring = Math.max(50, b.ring - (.25 + .75 * L) * .55); const a = Math.atan2(s.y - b.cy, s.x - b.cx), r = Math.hypot(s.x - b.cx, s.y - b.cy); if (p) { b.cx += (p.x - b.cx) * .006 * L; b.cy += (p.y - b.cy) * .006 * L; } s.steer(a + b.side * (Math.PI / 2 + clamp((r - b.ring) / 90, -1, 1))); s.boost = r > b.ring + 60 && L > .4; if (this.ahead(s, s.wang, 60) < 5) this.dodge(s, s.wang, L); return; }
      if (p && b.aggr && pd < see) {
        const vx = Math.cos(p.ang), vy = Math.sin(p.ang), rel = (s.x - p.x) * vx + (s.y - p.y) * vy, side = Math.sign((s.x - p.x) * -vy + (s.y - p.y) * vx) || 1;
        if (b.mind === 'coil' && len > TAU * 240 && pd < 700) { const rr = clamp(len / TAU * .92, 230, 520), a = Math.atan2(s.y - p.y, s.x - p.x); goal = a + b.side * (Math.PI / 2 + clamp((pd - rr) / 160, -1.1, 1.1)); want = L > .3 && pd > rr + 40; }
        else if (rel > 25 + 14 * s.sc && Math.abs(rel) < 420 && pd < 420) { goal = p.ang - side * (1.15 + .35 * L); want = b.dash; }     // level or ahead: cut across the nose
        else { const lead = 90 + pd * (.35 + .35 * L) + (p.boost ? 90 : 0), off = clamp(pd * .22, 45, 130) * side, tx = p.x + vx * lead - vy * off, ty = p.y + vy * lead + vx * off; goal = Math.atan2(ty - s.y, tx - s.x); want = b.dash && pd > 110 && s.sct > 6; }
        goal += b.noise;
      } else {
        if (!b.food || T > b.foodT || !this.food.has(b.food.id)) { b.food = null; let best = 0; const cx = s.x / this.ss | 0, cy = s.y / this.ss | 0; for (let i = cx - 2; i <= cx + 2; i++) for (let j = cy - 2; j <= cy + 2; j++) { const l = this.sec.get(i * 256 + j); if (l) for (const f of l) { if (f.target || f.keep) continue; const d = Math.hypot(f.x - s.x, f.y - s.y), v = f.sz * f.sz / (d + 90 + 160 * Math.abs(adiff(Math.atan2(f.y - s.y, f.x - s.x), s.ang))); if (v > best) { best = v; b.food = f; } } } b.foodT = T + 1500; }
        if (b.food) { goal = Math.atan2(b.food.y - s.y, b.food.x - s.x); want = L > .35 && b.food.sz > 50 && s.sct > 12; } else { b.wander += (R() - .5) * .5; goal = b.wander; }
      }
      if (!this.inside(s.x, s.y, 320)) { goal = Math.atan2(this.grd - s.y, this.grd - s.x); }
      const atk = p && b.aggr && pd < 450, safe = this.dodge(s, goal, L, atk ? 6 + Math.round(9 * L) : 0); s.boost = safe ? want : this.gap(s.x, s.y, s, 120) < 35 && L > .5 && s.sct > 4;
    }
  }
  ahead(s, cand, steps, fast) {   // how many 40 ms steps this choice survives
    let x = s.x, y = s.y, a = s.ang; const v = fast ? C.nsp3 : s.sp, m = C.mamu * s.scang * Math.min(1, v / C.spangdv) * 5, st = v / 4 * 5, r = 14.5 * s.sc;
    for (let k = 1; k <= steps; k++) { const d = adiff(cand, a); a += clamp(d, -m, m); x += Math.cos(a) * st; y += Math.sin(a) * st;
      if (!this.inside(x, y, r + 25)) return k; if (this.gap(x + Math.cos(a) * r * .6, y + Math.sin(a) * r * .6, s, 60) < r * .45 + 5) return k;
      for (const o of this.snakes.values()) { if (o === s || o.dead) continue; const t = Math.min(k, 14) * o.sp / 4 * 5, hx = o.x + Math.cos(o.ang) * t, hy = o.y + Math.sin(o.ang) * t; if (Math.abs(hx - x) < 60 && Math.abs(hy - y) < 60 && Math.hypot(hx - x, hy - y) < r + 14.5 * o.sc) return k; } }
    return steps + 1;
  }
  dodge(s, goal, L, h) {
    const H = h || 7 + Math.round(26 * L), first = this.ahead(s, goal, H); if (first > H) { s.steer(goal); return true; }
    let best = -1e9, pick = goal; for (const o of [0, .35, -.35, .75, -.75, 1.3, -1.3, 2, -2, 2.8, -2.8]) { const c = s.ang + o, k = this.ahead(s, c, H), v = k * 10 - Math.abs(adiff(c, goal)) * 5; if (v > best) { best = v; pick = c; } }
    s.steer(pick); return false;
  }
}
function seg(px, py, ax, ay, bx, by) { const vx = bx - ax, vy = by - ay, l = vx * vx + vy * vy, t = l ? clamp(((px - ax) * vx + (py - ay) * vy) / l, 0, 1) : 0; return Math.hypot(px - ax - vx * t, py - ay - vy * t); }
const u24 = v => { v = clamp(Math.round(v), 0, 16777215); return [v >> 16, v >> 8 & 255, v & 255]; };
const roomFor = m => { let w = rooms.get(m); if (!w) { rooms.set(m, w = new World(m)); if (w.cfg.dome) { w.signN = 0; w.sign(); } } return w; };

// ---------------------------------------------------------------- one connected game
const clients = new Set();
// NTL reads a quoted word out of the web greeting and stops if there isn't one: two letters per character
function webWord(b, word) { [...word].forEach((ch, n) => [ch.charCodeAt(0) >> 4, ch.charCodeAt(0) & 15].forEach((v, k) => { const p = 2 * n + k; b[1 + p] = 97 + (v + 23 + 17 * p) % 26; })); }

class Client {
  constructor(sock, ws) { this.sock = sock; this.ws = ws; this.out = []; this.outN = 0; this.framed = false; this.secs = new Set(); this.seen = new Map(); this.snake = null; this.world = null; this.nick = ''; this.skin = 0; this.acc = 255; this.cusk = null; this.god = false;
    this.lastL = this.lastM = this.lastSp = this.lastTurn = this.lastFam = 0; this.turnV = this.famV = -1; this.sentSp = 0; this.kills = 0; this.escapes = 0; this.app = ws ? 'Wyrm / web' : '2.0.2 app'; this.started = false; this.phone = null; this.hello = now(); this.reset(); }
  reset() { this.m = { ping: [], steer: [], hitch: 0, pings: 0, lastPing: 0, lastSteer: 0, boosts: 0, lastBoost: 0, tapMin: 0, holdMs: 0, laps: [], lapA: 0, lapT: 0, lapI: 0, lapL: 0, gates: [], gateEff: [], travelled: 0, turnA: 0, turnI: 0, t0: now() }; this.tgt = null; }
  // ---- sending
  raw(b) { if (!this.sock.destroyed) this.sock.write(b); }
  first(b) { b = Buffer.from(b); if (this.ws) this.raw(wsFrame(b)); else { const h = Buffer.alloc(4); h.writeUInt32BE(b.length); this.raw(Buffer.concat([h, b])); } }
  q(b) { this.out.push(b); this.outN += b.length + 2; }
  flush() {
    if (!this.outN || this.sock.destroyed) return; if (this.sock.writableLength > 1 << 20) { this.sock.destroy(); return; }
    if (this.ws) { let part = []; const send = () => { if (part.length) this.raw(wsFrame(Buffer.concat(part))); part = []; }; for (const m of this.out) { if (m.length >= 8192) { send(); this.raw(wsFrame(Buffer.from(m))); } else part.push(Buffer.from([m.length >> 8, m.length & 255, ...m])); } send(); }
    else { const b = Buffer.allocUnsafe(this.outN); let i = 0; for (const m of this.out) { b[i++] = m.length >> 8; b[i++] = m.length & 255; for (let k = 0; k < m.length; k++) b[i++] = m[k]; } this.raw(b); }
    this.out = []; this.outN = 0;
  }
  challenge() { if (this.asked) return; this.asked = true; const n = this.ws ? 184 : 32, b = [this.ws ? 0x36 : 0x6b]; for (let i = 0; i < n; i++) b.push((R() < .5 ? 65 : 97) + (R() * 26 | 0)); if (this.ws) webWord(b, "'xented'"); this.first(b); }
  join(b) {
    if (this.started) return; this.started = true;
    let i = b[1] === 30 ? 24 : 4; this.ver = b[2] << 8 | b[3]; this.skin = b[i++] || 0; const nl = Math.min(b[i++] || 0, 48); this.nick = b.subarray(i, i + nl).toString('latin1'); i += nl + 1; const pk = this.nick.match(/^\x02(\w+):(\d+):(.*)$/s); if (pk) this.nick = pk[3]; this.nick = this.nick.replace(/\x00.*$/s, '').slice(0, 24); this.acc = b[i] ?? 255; i++;
    const sk = b.subarray(i); if (sk.length > 9 && sk.length < 260 && sk[0] === 255) this.cusk = [0, 0, 0, 0, 0, 0, 0, 0, ...sk.subarray(8)];
    const cmd = this.nick.trim().toLowerCase().match(/^\/?(lab|dome|battle|arena|duel|escape|swarm|farm)\b/), mode = cmd ? cmd[1] : pk && MODES[pk[1]] ? pk[1] : settings.mode;
    if (settings.locked || [...clients].filter(c => c.snake).length >= MAX_PLAYERS) { this.sock.destroy(); return; }
    const w = this.world = roomFor(mode); w.lastPlayer = now(); if (pk) { const lv = +pk[2]; w.auto = !lv; if (lv && ![...w.clients].some(c => c !== this && c.snake && !c.snake.dead)) w.level = clamp(lv, 1, 10); } this.lifeStart = now(); this.kills = this.escapes = this.peak = 0; this.reset();
    const s = w.spawnPlayer(this), g = { ...C, grd: w.grd, sector: w.ss, sectors: w.sectors };
    this.first([0x61, ...u24(g.grd), g.mscps >> 8, g.mscps & 255, g.sector >> 8, g.sector & 255, g.sectors >> 8, g.sectors & 255, g.spangdv * 10, ...u16(g.nsp1 * 100), ...u16(g.nsp2 * 100), ...u16(g.nsp3 * 100), ...u16(g.mamu * 1e3), ...u16(g.mamu2 * 1e3), ...u16(g.cst * 1e3), g.proto, g.msl, SERVER_NO >> 8, SERVER_NO & 255, ...u24(w.radius), 0]);
    this.see(s); this.view(); this.flush();
    console.log(`join ${this.app} v${this.ver} "${this.nick}" -> ${mode}`);
  }
  see(s) {                      // full snake: header, tail, half-unit steps, then the head as one exact direction
    const a = Math.round(s.ang / TAU * 16777215), w = Math.round(s.wang / TAU * 16777215), nk = Buffer.from(s.nick.slice(0, 24), 'latin1'), n = s.px.length, sk = s.cusk || [];
    const b = [0x73, s.id >> 8, s.id & 255, ...u24(a), 48 + s.dir, ...u24(w), ...u16(s.sp * 1e3), ...u24((s.fam >= 1 && s.sct <= 2 ? .99999 : frac(s.fam)) * 16777215), s.skin, ...u24(s.x * 5), ...u24(s.y * 5), nk.length, ...nk, sk.length, ...sk, s.acc];
    let x = Math.round(s.px[0] * 5) / 5, y = Math.round(s.py[0] * 5) / 5; b.push(...u24(x * 5), ...u24(y * 5));
    for (let i = 1; i < n - 1; i++) { const dx = clamp(Math.round((s.px[i] - x) * 2) + 127, 0, 254), dy = clamp(Math.round((s.py[i] - y) * 2) + 127, 0, 254); b.push(dx, dy); x += (dx - 127) / 2; y += (dy - 127) / 2; }
    const ia = Math.round(wrap(Math.atan2(s.py[n - 1] - y, s.px[n - 1] - x)) / A16) & 65535; b.push(ia >> 8, ia & 255); this.q(b); this.seen.set(s.id, { turnV: s.turnV, famV: s.famV, sp: s.sp, t: 0, f: 0 });
  }
  view() {                      // which food sectors and which snakes this player should know about
    const w = this.world, s = this.snake, cx = s.x, cy = s.y, A = w.cfg.dome ? 1e5 : AOI, r = A, r2 = A + w.ss * 1.5;
    const x0 = Math.max(0, Math.floor((cx - r) / w.ss)), x1 = Math.min(w.sectors - 1, Math.floor((cx + r) / w.ss)), y0 = Math.max(0, Math.floor((cy - r) / w.ss)), y1 = Math.min(w.sectors - 1, Math.floor((cy + r) / w.ss));
    if (this.secs.size < w.sectors ** 2 || !w.cfg.dome) for (let i = x0; i <= x1; i++) for (let j = y0; j <= y1; j++) { const k = i * 256 + j; if (this.secs.has(k)) continue; this.secs.add(k); this.q([0x57, i, j]); const l = w.sec.get(k); if (l && l.size) { const b = [0x46, i, j]; for (const f of l) b.push(f.cv, f.rx, f.ry, f.sz); this.q(b); } }
    if (!w.cfg.dome) for (const k of this.secs) { const i = k >> 8, j = k & 255, mx = (i + .5) * w.ss, my = (j + .5) * w.ss; if (Math.abs(mx - cx) > r2 || Math.abs(my - cy) > r2) { this.secs.delete(k); this.q([0x77, i, j]); } }
    for (const o of w.snakes.values()) { if (o === s || o.dead) continue; const lim = this.seen.has(o.id) ? A + 500 : A; let hit = Math.abs(o.x - cx) < lim && Math.abs(o.y - cy) < lim; for (let i = 0; !hit && i < o.px.length; i += 4) hit = Math.abs(o.px[i] - cx) < lim && Math.abs(o.py[i] - cy) < lim;
      if (hit && !this.seen.has(o.id)) this.see(o); else if (!hit && this.seen.has(o.id)) { this.seen.delete(o.id); this.q([0x73, o.id >> 8, o.id & 255, 0]); } }
  }
  turns(T) {                    // steering, speed and growth, sent only when they change
    for (const [id, v] of this.seen) { const s = this.world.snakes.get(id); if (!s) continue; const own = s === this.snake, h = own ? [] : [id >> 8, id & 255], gap = own ? 14 : 46;
      if (T - v.t >= gap) { const t = v.turnV !== s.turnV, p = Math.abs(v.sp - s.sp) >= .05 || (v.sp !== s.sp && (s.accel === 0 || s.accel === 1)); if (t || p) { v.t = T; v.turnV = s.turnV; const a = Math.round(s.ang / TAU * 256) & 255, w = Math.round(s.wang / TAU * 256) & 255, q = clamp(Math.round(s.sp * 18), 0, 255); if (p) v.sp = s.sp;
        if (t && s.dir) { if (p) this.q(own ? [s.dir === 1 ? 0x64 : 0x37, a, w, q] : [s.dir === 1 ? 0x65 : 0x34, ...h, a, w, q]); else this.q([s.dir === 1 ? 0x33 : 0x35, ...h, a, w]); }
        else if (t) this.q(p ? [0x65, ...h, a, q] : [0x65, ...h, a]); else this.q([0x33, ...h, q]); } }
      if (v.famV !== s.famV && T - v.f >= (own ? 90 : 350)) { v.f = T; v.famV = s.famV; this.q([0x68, id >> 8, id & 255, ...u24(frac(s.fam) * 16777215)]); } }
  }
  board() {
    const w = this.world, rows = []; let own = 0, rank = 1, total = w.snakes.size;
    if (w.mode === 'lab') { const r = this.report(); for (const [t, v] of [['Targets hit', r.gates], ['Target speed %', r.gateEff], ['Steer every ms (66 ok)', r.steer], ['Steer jitter ms (5 ok)', r.steerSd], ['Ping gap ms (315 ok)', r.ping], ['Hitches per 100', r.hitch], ...(r.phone ? [['Touch delay ms (13 ok)', Math.round(r.phone.touch)], ['Frames per second', Math.round(r.phone.fps)]] : []), ['Tightest circle %', r.circle], ['Boost taps', r.boosts], ['Shortest boost ms', r.tapMin]].slice(0, 10)) { const [a, f] = boardFor(v); rows.push([a, f, rows.length % 9, t]); } }
    else { const l = [...w.snakes.values()].sort((a, b) => scoreOf(b.sct, b.fam) - scoreOf(a.sct, a.fam)); rank = l.indexOf(this.snake) + 1 || total; l.slice(0, 10).forEach((s, i) => { if (s === this.snake) own = i + 1; rows.push([s.sct, frac(s.fam), s.skin % 9, s === this.snake ? '' : s.nick]); }); }
    const b = [0x6c, own, rank >> 8, rank & 255, total >> 8, total & 255]; for (const [a, f, c, t] of rows) { const n = Buffer.from(t, 'latin1'); b.push(a >> 8, a & 255, ...u24(f * 16777215), c, n.length, ...n); } this.q(b);
  }
  minimap() {                   // 80 x 80 dots, last cell first, runs of blanks packed
    const dome = this.world.ringR, z = dome ? 160 : 80, g = new Uint8Array(z * z), k = z / (this.world.grd * 2), o = 0; for (const s of this.world.snakes.values()) for (let i = 0; i < s.px.length; i += 3) { const x = (s.px[i] - o) * k | 0, y = (s.py[i] - o) * k | 0; if (x >= 0 && y >= 0 && x < z && y < z) g[y * z + x] = 1; }
    if (dome) for (let a = 0; a < 1200; a++) { const x = (this.world.grd + Math.cos(a / 1200 * TAU) * dome) * k | 0, y = (this.world.grd + Math.sin(a / 1200 * TAU) * dome) * k | 0; g[y * z + x] = 1; }
    const b = [0x4d, 0, z]; let i = z * z - 1; for (;;) { let n = 0; while (i >= 0 && !g[i] && n < 126) { n++; i--; } if (i < 0) break; if (n) { b.push(128 + n); continue; } let v = 0; for (let t = 64; t; t >>= 1, i--) if (i >= 0 && g[i]) v |= t; b.push(v); } this.q(b);
  }
  tick(T) {
    const s = this.snake; if (s && !s.dead) { if (T - (this.lastV || 0) > 120) { this.lastV = T; this.view(); } this.turns(T); }
    if (this.world && T - this.lastL > (this.world.mode === 'lab' ? 1000 : 2000)) { this.lastL = T; this.board(); } if (this.world && T - this.lastM > 1000) { this.lastM = T; this.minimap(); } this.flush();
  }
  died(s, by) {
    this.q([0x73, s.id >> 8, s.id & 255, 1]); this.q([0x76, 0]); this.flush(); this.finish(s, by);
  }
  finish(s, by) {
    if (this.saved) return; this.saved = true; const r = this.report(); history.unshift({ at: Date.now(), label: settings.label, app: this.app, nick: this.nick, mode: this.world.mode, level: +this.world.level.toFixed(1), secs: Math.round((now() - this.lifeStart) / 1e3), score: scoreOf(s.sct, s.fam), kills: this.kills, escapes: this.escapes, by: by ? by.nick : 'wall', ...r }); history = history.slice(0, 200); save();
  }
  // ---- what the phone sends
  got(b, T) {
    if (!b.length) return; const c = b[0], m = this.m;
    if (!this.started) { if (c === 1) return; if (c === 0x70) { this.first([0x70]); return; } if (c === 0x63) { this.challenge(); return; } if (c === 0x73 && b.length >= (this.ws ? 6 : 8)) { this.join(b); return; } return; }
    if (b.length !== 1) return; const s = this.snake;
    if (c === 251) { this.q([0x70]); this.flush(); if (m.lastPing) { const g = T - m.lastPing; if (g > 200 && g < 5000) { m.pings++; if (g > 345) m.hitch++; if (g < 900) push(m.ping, g, 300); } } m.lastPing = T; return; }
    if (!s || s.dead) return;
    if (c <= 250) { s.command(c); if (m.lastSteer) { const g = T - m.lastSteer; if (g > 20 && g < 110) push(m.steer, g, 400); } m.lastSteer = T; return; }
    if (c === 253) { if (!s.boost) { s.command(c); m.boosts++; m.lastBoost = T; } return; }
    if (c === 254 && s.boost) { s.command(c); const h = T - m.lastBoost; m.holdMs += h; if (!m.tapMin || h < m.tapMin) m.tapMin = h; }
  }
  track(s, turned, csp, rate) { if (s.pn % 8 === 0) this.peak = Math.max(this.peak || 0, scoreOf(s.sct, s.fam));  // circles: how close to the tightest possible turn, over full laps
    const m = this.m; m.travelled += csp; if (Math.abs(turned) > rate * .2 && (m.lapA === 0 || Math.sign(m.lapA) === Math.sign(turned))) { m.lapA += turned; m.lapT += TICK; m.lapI += Math.abs(turned) / rate * TICK; m.gap = 0; } else if (m.lapA) { m.gap = (m.gap || 0) + TICK; m.lapT += TICK; if (m.gap > 160 || (turned && Math.sign(turned) !== Math.sign(m.lapA) && Math.abs(turned) > rate * .2)) { m.lapA = m.lapT = m.lapI = 0; m.gap = 0; } }
    if (Math.abs(m.lapA) >= TAU) { push(m.laps, 100 * m.lapI / m.lapT, 50); m.lapA = m.lapT = m.lapI = 0; }
  }
  gate() { const m = this.m; if (this.tgt) { const t = now() - this.tgt.at; push(m.gates, t, 500); push(m.gateEff, 100 * this.tgt.ideal / t, 60); } }
  report() {
    const m = this.m, r = { ping: Math.round(mean(m.ping)), pingSd: +sd(m.ping).toFixed(1), steer: Math.round(mean(m.steer)), steerMed: Math.round(med(m.steer)), steerSd: +sd(m.steer).toFixed(1), n: m.steer.length, pings: m.pings, hitch: m.pings ? Math.round(100 * m.hitch / m.pings) : 0, boosts: m.boosts, tapMin: Math.round(m.tapMin), circle: Math.round(Math.max(0, ...m.laps)), laps: m.laps.length, gates: m.gates.length, gateMs: Math.round(mean(m.gates)), gateEff: Math.round(mean(m.gateEff)) };
    if (this.phone) r.phone = this.phone;
    r.verdict = this.phone && this.phone.touch > 19 ? 'iOS is handing over touches late' : m.pings < 20 || m.steer.length < 40 ? 'Keep playing, still reading' : r.ping > 325 || r.hitch > 6 ? 'Game is dropping frames' : r.steer > 72 ? 'Steering is going out late' : r.steerSd > 14 ? 'Connection or phone is uneven' : 'Same rhythm as December'; return r;
  }
  close() { if (this.gone) return; this.gone = true; clients.delete(this); const s = this.snake; if (this.world) { this.world.clients.delete(this); if (s && !s.dead) { this.finish(s, { nick: 'left' }); this.world.remove(s, 0); } if (this.world.target && !this.world.clients.size) { this.world.delFood(this.world.target); this.world.target = null; } } }
}
const push = (a, v, n) => { a.push(v); if (a.length > n) a.shift(); };
const u16 = v => { v = clamp(Math.round(v), 0, 65535); return [v >> 8, v & 255]; };
function wsFrame(b) { const n = b.length; let h; if (n < 126) h = Buffer.from([0x82, n]); else if (n < 65536) h = Buffer.from([0x82, 126, n >> 8, n & 255]); else { h = Buffer.alloc(10); h[0] = 0x82; h[1] = 127; h.writeUInt32BE(n, 6); } return Buffer.concat([h, b]); }

// ---------------------------------------------------------------- the clock: fixed 8 ms steps however late the timer is
// Hidden practice: while somebody plays, spare time goes into a second dome where the bots only fight each other (and slower,
// more human ones), so they collect many more lives. It has its own clock and stops at once when the real game needs the time.
let gym = null, gymT = 1000, gymN = 0;
function practise(until) {
  if (!gym) { gym = new World('dome'); gym.practice = true; gym.level = 10; gym.radius = 2700; gym.populate = function (T) { this.respawn = this.respawn.filter(t => t > T); if (this.snakes.size + this.respawn.length < 18) this.spawnBot(); }; }
  for (let i = 0; i < 2 && performance.now() < until; i++) { gymT += TICK; simT = gymT; try { gym.step(); } finally { simT = null; } gymN++; }
}
let acc = 0, last = now(), load = 0, late = 0;
setInterval(() => {
  const T = now(), dt = T - last; last = T; acc += dt; if (dt > late) late = dt; if (acc > 400) acc = 400;
  while (acc >= TICK) { acc -= TICK; for (const [k, w] of rooms) if (w.clients.size) { w.lastPlayer = T; w.step(); } else if (T - w.lastPlayer > 30000) rooms.delete(k); }
  for (const c of clients) if (c.world) c.tick(T); else if (T - c.hello > 15000) { c.sock.destroy(); }
  load += (now() - T - load) * .02;
  if (!process.env.NO_PRACTICE && DATA && load < 3 && acc < TICK && [...rooms.values()].some(w => w.clients.size)) practise(T + 4);
}, TICK);
setInterval(() => { late = 0; }, 10000);

// ---------------------------------------------------------------- connections
const server = net.createServer(sock => {
  if (connCount > 200) { sock.destroy(); return; } connCount++; sock.setNoDelay(true); let buf = Buffer.alloc(0), kind = null, cl = null;
  const bye = () => { if (cl) cl.close(); }; sock.on('error', bye); sock.on('close', () => { connCount--; bye(); }); sock.setTimeout(60000, () => sock.destroy());
  sock.on('data', d => {
    const T = now(); buf = buf.length ? Buffer.concat([buf, d]) : d; if (buf.length > 65536) { sock.destroy(); return; }
    if (!kind) { if (buf[0] === 0) { kind = 'app'; cl = new Client(sock, false); clients.add(cl); } else { const e = buf.indexOf('\r\n\r\n'); if (e < 0) return; const head = buf.subarray(0, e).toString('latin1'), body = buf.subarray(e + 4), key = head.match(/\r\nsec-websocket-key: *(\S+)/i);
        if (key) { sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + crypto.createHash('sha1').update(key[1] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64') + '\r\n\r\n'); kind = 'ws'; buf = body; cl = new Client(sock, true); clients.add(cl); }
        else { const len = +(head.match(/\r\ncontent-length: *(\d+)/i)?.[1] || 0); if (len > 4096) { sock.destroy(); return; } if (body.length < len) return; buf = Buffer.alloc(0); http(sock, head, body.toString('utf8')); return; } } }
    if (kind === 'app') for (;;) { const w = cl.started ? 2 : 4; if (buf.length < w) return; const n = w === 4 ? buf.readUInt32BE(0) : buf.readUInt16BE(0); if (n > 2048) { sock.destroy(); return; } if (buf.length < w + n) return; const m = buf.subarray(w, w + n); buf = buf.subarray(w + n); cl.got(m, T); }
    if (kind === 'ws') for (;;) { if (buf.length < 2) return; const op = buf[0] & 15, mk = buf[1] & 128; let n = buf[1] & 127, h = 2; if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); h = 4; } else if (n === 127) { sock.destroy(); return; } if (n > 4096) { sock.destroy(); return; } const tot = h + (mk ? 4 : 0) + n; if (buf.length < tot) return; const m = Buffer.from(buf.subarray(tot - n, tot)); if (mk) for (let i = 0; i < n; i++) m[i] ^= buf[h + (i & 3)]; buf = buf.subarray(tot);
      if (op === 8) { sock.end(); return; } if (op === 9) { cl.raw(Buffer.concat([Buffer.from([0x8a, m.length]), m])); continue; } if (op === 1 || op === 2) cl.got(m, T); }
  });
});

// ---------------------------------------------------------------- control page
const tries = []; const same = (a, b) => { const x = crypto.createHash('sha256').update(a).digest(), y = crypto.createHash('sha256').update(b).digest(); return crypto.timingSafeEqual(x, y); };
function http(sock, head, body) {
  const [m, path] = head.split(' '), send = (code, type, b) => { b = Buffer.from(b); sock.write(`HTTP/1.1 ${code}\r\nContent-Type: ${type}\r\nContent-Length: ${b.length}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nX-Frame-Options: DENY\r\nConnection: close\r\n\r\n`); sock.end(b); };
  if (path === '/phone' && m === 'POST') { const c = [...clients].filter(c => !c.ws && c.world).sort((a, b) => b.lifeStart - a.lifeStart)[0]; let d; try { d = JSON.parse(body); } catch { return send('400 Bad Request', 'text/plain', 'no'); }
    if (c && d) { const n = (v, hi) => Number.isFinite(+v) ? clamp(+v, 0, hi) : 0; c.phone = { ios: String(d.ios || '').replace(/[^0-9.]/g, '').slice(0, 12), touch: n(d.touch, 500), peak: n(d.peak, 500), fps: n(d.fps, 240), worst: n(d.worst, 5000), rtt: n(d.rtt, 5000), at: Date.now() }; if (Number.isInteger(d.level) && d.level >= 0 && d.level <= 10) { c.world.auto = !d.level; if (d.level) c.world.level = d.level; } } return send('200 OK', 'text/plain', c ? `Length ${c.peak || 10}  \u00b7  ${c.kills} kill${c.kills === 1 ? '' : 's'}  \u00b7  Bots at level ${Math.round(c.world.level)}, learnt from ${brain.lives.toLocaleString("en-GB")} lives` : ''); }
  if (path === '/' || path === '/index.html') return send('200 OK', 'text/html; charset=utf-8', PAGE); if (path === '/health') return send('200 OK', 'text/plain', 'ok'); if (!path.startsWith('/api/')) return send('404 Not Found', 'text/plain', 'not found');
  const T = now(); while (tries.length && T - tries[0] > 60000) tries.shift(); if (tries.length > 20) return send('429 Too Many Requests', 'text/plain', 'wait a minute');
  const k = head.match(/\r\nx-key: *(\S+)/i)?.[1] || ''; if (!same(k, KEY)) { tries.push(T); return send('401 Unauthorized', 'text/plain', 'wrong key'); }
  if (path === '/api/set' && m === 'POST') { let d; try { d = JSON.parse(body); } catch { return send('400 Bad Request', 'text/plain', 'bad json'); }
    if (MODES[d.mode]) settings.mode = d.mode; if (typeof d.level === 'number') { settings.level = clamp(d.level, 1, 10); for (const w of rooms.values()) w.level = settings.level; } if (typeof d.auto === 'boolean') { settings.auto = d.auto; for (const w of rooms.values()) w.auto = d.auto; } if (typeof d.locked === 'boolean') settings.locked = d.locked; if (typeof d.label === 'string') settings.label = d.label.slice(0, 40);
    const md = MODES[d.for] ? d.for : settings.mode; if (typeof d.bots === 'number') { settings.bots[md] = clamp(d.bots | 0, 0, 30); const w = rooms.get(md); if (w && md !== 'escape') { const b = [...w.snakes.values()].filter(s => s.bot); while (b.length > settings.bots[md]) w.remove(b.pop(), 0); } } if (typeof d.size === 'number') settings.size[md] = clamp(d.size | 0, 2, 420);
    if (typeof d.god === 'boolean') for (const c of clients) c.god = d.god; if (d.clear) history = []; save(); }
  send('200 OK', 'application/json', JSON.stringify({ brain: { lives: brain.lives, practice: brain.practice, kills: brain.kills, human: brain.human, moves: judge.n, yours: reader.n[0], miss: judge.loss }, settings, base: BASE, modes: Object.fromEntries(Object.entries(MODES).map(([k, v]) => [k, { title: v.title, info: v.info, bots: settings.bots[k] ?? v.bots, size: settings.size[k] ?? v.size }])), load: +load.toFixed(2), late: Math.round(late), players: [...clients].filter(c => c.world).map(c => ({ nick: c.nick, app: c.app, mode: c.world.mode, alive: !!c.snake && !c.snake.dead, level: +c.world.level.toFixed(1), score: c.snake ? scoreOf(c.snake.sct, c.snake.fam) : 0, kills: c.kills, escapes: c.escapes, god: c.god, bots: [...c.world.snakes.values()].filter(s => s.bot).length, ...c.report() })), history: history.slice(0, 60) }));
}
const PAGE = /*PAGE*/'<!doctype html><title>XENTED</title>'/*END*/;

if (process.env.TEST) globalThis.__x = { PRO, START, reader, judge, Judge, brain, Brain, mix, Snake, rooms, clients, settings, MODES, World, Client };
process.on('uncaughtException', e => console.error('error', e)); process.on('SIGTERM', () => process.exit(0));
server.on('error', e => { console.log(e.code === 'EADDRINUSE' ? 'It is already running in another window.' : 'Could not start: ' + e.message); setTimeout(() => process.exit(1), 15000); });
server.listen(PORT, '0.0.0.0', () => {
  if (HOSTED) { console.log(`XENTED training server on port ${PORT}`); return; }
  save(); const ips = Object.values(os.networkInterfaces()).flat().filter(i => i && (i.family === 'IPv4' || i.family === 4) && !i.internal && !i.address.startsWith('169.254.')).map(i => i.address), rank = a => a.startsWith('192.168.') ? 0 : a.startsWith('10.') ? 1 : 2; ips.sort((a, b) => rank(a) - rank(b));
  console.log(`\n  XENTED TRAINING SERVER is running. Keep this window open.\n\n  In the game, type:       ${ips[0] || 'this computer has no network'}:${PORT}${ips.length > 1 ? `\n  If that fails, try:      ${ips.slice(1, 4).map(i => i + ':' + PORT).join('  or  ')}` : ''}\n\n  Controls, in a browser:  http://${ips[0] || 'localhost'}:${PORT}\n  Owner key:               ${KEY}\n\n  Your phone must be on the same Wi-Fi. If Windows asks, allow it on private networks.\n`);
});
