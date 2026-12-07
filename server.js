'use strict';
/*
 * CREDIT CLASH — live multiplayer financial-literacy quiz server.
 * Zero dependencies. Run:  node server.js   (then open http://localhost:3000)
 * HTTP + Server-Sent Events, so it works behind almost any proxy / host.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const INDEX = path.join(__dirname, 'index.html');

// ---- game constants -------------------------------------------------------
const START_CREDIT = 600, MIN_CREDIT = 300, MAX_CREDIT = 850;
const COUNTDOWN_MS = 3000, REVEAL_MS = 4000, BOARD_MS = 3000;
const MAX_PLAYERS = 150, MAX_GAMES = 300, MAX_QUESTIONS = 50;
const IDLE_GAME_MS = 4 * 60 * 60 * 1000;

const games = new Map();

// ---- helpers ---------------------------------------------------------------
const rid = (n = 12) => crypto.randomBytes(n).toString('hex');
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const clean = (s, max) =>
  String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

function makePin() {
  for (let i = 0; i < 200; i++) {
    const pin = String(crypto.randomInt(100000, 1000000));
    if (!games.has(pin)) return pin;
  }
  return null;
}

function validateQuestions(raw, defaultTime) {
  if (!Array.isArray(raw) || raw.length < 1) throw new Error('Add at least one question.');
  if (raw.length > MAX_QUESTIONS) throw new Error('Max ' + MAX_QUESTIONS + ' questions.');
  return raw.map((q, i) => {
    const text = clean(q && q.text, 300);
    if (!text) throw new Error('Question ' + (i + 1) + ' needs text.');
    const optsIn = Array.isArray(q.options) ? q.options.slice(0, 4) : [];
    const options = [];
    let correct = -1;
    optsIn.forEach((o, idx) => {
      const t = clean(o, 120);
      if (!t) return;
      if (idx === q.correct) correct = options.length;
      options.push(t);
    });
    if (options.length < 2) throw new Error('Question ' + (i + 1) + ' needs at least 2 answers.');
    if (correct < 0) throw new Error('Question ' + (i + 1) + ' needs a correct answer picked.');
    const t = parseInt(q.time, 10);
    const time = clamp(Number.isFinite(t) && t > 0 ? t : defaultTime, 5, 120);
    return { text, options, correct, explanation: clean(q.explanation, 400), time };
  });
}

function perQuestionPoints(g) {
  return clamp(Math.round(280 / g.questions.length), 15, 60);
}

// choose which questions get played: the first `count`, or a random `count` when shuffle is on
function pickQuestions(g) {
  const pool = g.pool.slice();
  if (g.shuffle) for (let i = pool.length - 1; i > 0; i--) { const j = crypto.randomInt(0, i + 1); [pool[i], pool[j]] = [pool[j], pool[i]]; }
  return pool.slice(0, g.count);
}

function rankPlayers(g) {
  const list = [...g.players.values()].sort(
    (a, b) => b.credit - a.credit || b.correct - a.correct || a.totalMs - b.totalMs || a.joinedAt - b.joinedAt
  );
  list.forEach((p, i) => { p.rank = i + 1; });
  return list;
}

function touch(g) { g.lastActive = Date.now(); }

// ---- views -----------------------------------------------------------------
function questionPublic(g) {
  const q = g.questions[g.qIndex];
  if (!q) return null;
  return { text: q.text, options: q.options, time: q.time };
}

function remaining(g) {
  return g.phaseEnd ? Math.max(0, g.phaseEnd - Date.now()) : 0;
}

function gameLeft(g) {
  return g.deadline && g.phase !== 'lobby' && g.phase !== 'final' ? Math.max(0, g.deadline - Date.now()) : null;
}

function playerPublic(p, g) {
  const a = g.answers.get(p.id);
  return {
    id: p.id, name: p.name, emoji: p.emoji, credit: p.credit, prevCredit: p.prevCredit,
    rank: p.rank, prevRank: p.prevRank, streak: p.streak, bestStreak: p.bestStreak,
    correct: p.correct, connected: p.conns > 0, answered: !!a, last: p.last,
  };
}

function hostView(g) {
  const ranked = rankPlayers(g);
  const inQ = g.phase === 'question';
  const reveal = g.phase === 'reveal' || g.phase === 'board' || g.phase === 'final';
  const q = g.qIndex >= 0 ? g.questions[g.qIndex] : null;
  const v = {
    role: 'host', phase: g.phase, pin: g.pin, title: g.title,
    qIndex: g.qIndex, total: g.questions.length, remainingMs: remaining(g), gameLeftMs: gameLeft(g), maxMs: g.maxMs,
    musicOn: g.musicOn, auto: g.auto, poolSize: g.pool.length,
    players: ranked.map((p) => playerPublic(p, g)),
    answeredCount: g.answers.size,
    connectedCount: ranked.filter((p) => p.conns > 0).length,
  };
  if (q && (inQ || g.phase === 'countdown' || reveal)) v.q = questionPublic(g);
  if (q && g.phase === 'reveal') {
    v.correct = q.correct; v.explanation = q.explanation; v.dist = g.dist;
    v.stats = g.stats;
  }
  if (g.phase === 'board' || g.phase === 'final') { v.dist = g.dist; v.stats = g.stats; }
  if (g.phase === 'board' && q) { v.correct = q.correct; }
  return v;
}

function playerView(g, p) {
  rankPlayers(g);
  const q = g.qIndex >= 0 ? g.questions[g.qIndex] : null;
  const a = g.answers.get(p.id);
  const sorted = [...g.players.values()].sort((x, y) => x.rank - y.rank);
  const v = {
    role: 'player', phase: g.phase, pin: g.pin, title: g.title,
    qIndex: g.qIndex, total: g.questions.length, remainingMs: remaining(g), gameLeftMs: gameLeft(g), maxMs: g.maxMs,
    musicOn: g.musicOn,
    playerCount: g.players.size,
    me: {
      id: p.id, name: p.name, emoji: p.emoji, credit: p.credit, prevCredit: p.prevCredit,
      rank: p.rank, prevRank: p.prevRank, streak: p.streak, bestStreak: p.bestStreak,
      correct: p.correct, answered: !!a, choice: a ? a.choice : null, last: p.last,
    },
  };
  if (q && (g.phase === 'question' || g.phase === 'reveal' || g.phase === 'board' || g.phase === 'final')) {
    v.q = questionPublic(g);
  }
  if (q && (g.phase === 'reveal' || g.phase === 'board')) {
    v.correct = q.correct; v.explanation = q.explanation;
  }
  if (g.phase === 'reveal' || g.phase === 'board' || g.phase === 'final') {
    const above = p.rank > 1 ? sorted[p.rank - 2] : null;
    const below = p.rank < sorted.length ? sorted[p.rank] : null;
    v.above = above ? { name: above.name, emoji: above.emoji, gap: above.credit - p.credit } : null;
    v.below = below ? { name: below.name, emoji: below.emoji, gap: p.credit - below.credit } : null;
    v.top = sorted.slice(0, g.phase === 'final' ? 10 : 5).map((x) => ({
      id: x.id, name: x.name, emoji: x.emoji, credit: x.credit, rank: x.rank,
    }));
  }
  if (g.phase === 'final') {
    v.stats = { correct: p.correct, answered: g.questions.length, bestStreak: p.bestStreak };
  }
  return v;
}

// ---- SSE -------------------------------------------------------------------
function sendEvent(c, name, data) {
  try { c.res.write('event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n'); } catch (e) { /* closed */ }
}

function sendState(g, c) {
  if (c.role === 'host') return sendEvent(c, 'state', hostView(g));
  const p = g.players.get(c.pid);
  if (!p) return sendEvent(c, 'gone', { reason: 'removed' });
  sendEvent(c, 'state', playerView(g, p));
}

function push(g, immediate) {
  touch(g);
  if (immediate) {
    clearTimeout(g.pushTimer); g.pushTimer = null;
    for (const c of g.clients) sendState(g, c);
    return;
  }
  if (g.pushTimer) return;
  g.pushTimer = setTimeout(() => {
    g.pushTimer = null;
    for (const c of g.clients) sendState(g, c);
  }, 120);
}

// ---- game flow -------------------------------------------------------------
function clearTimer(g) { clearTimeout(g.timer); g.timer = null; }

function beginCountdown(g) {
  clearTimer(g);
  if (!g.startedAt) {
    g.startedAt = Date.now(); g.deadline = g.startedAt + g.maxMs;
    g.deadlineTimer = setTimeout(() => finishNow(g), g.maxMs);
  } else if (g.deadline - Date.now() < COUNTDOWN_MS + 5000) { return finishNow(g); }
  g.qIndex += 1;
  g.phase = 'countdown';
  g.answers = new Map();
  g.phaseEnd = Date.now() + COUNTDOWN_MS;
  for (const p of g.players.values()) p.prevRank = p.rank;
  g.timer = setTimeout(() => beginQuestion(g), COUNTDOWN_MS);
  push(g, true);
}

function beginQuestion(g) {
  clearTimer(g);
  const q = g.questions[g.qIndex];
  g.phase = 'question';
  g.phaseStart = Date.now();
  g.phaseEnd = g.phaseStart + q.time * 1000;
  g.timer = setTimeout(() => reveal(g), q.time * 1000 + 250);
  push(g, true);
}

function allAnswered(g) {
  let connected = 0;
  for (const p of g.players.values()) {
    if (p.conns > 0) { connected++; if (!g.answers.has(p.id)) return false; }
  }
  return connected > 0;
}

function reveal(g) {
  if (g.phase !== 'question') return;
  clearTimer(g);
  const q = g.questions[g.qIndex];
  const G = perQuestionPoints(g);
  const dist = q.options.map(() => 0);
  const stats = { right: 0, wrong: 0, missed: 0 };
  rankPlayers(g);
  for (const p of g.players.values()) {
    p.prevCredit = p.credit;
    p.prevRank = p.rank;
    const ans = g.answers.get(p.id);
    let delta, base = 0, speedBonus = 0, streakBonus = 0, kind;
    if (ans) dist[ans.choice]++;
    if (ans && ans.choice === q.correct) {
      const speed = clamp(1 - ans.ms / (q.time * 1000), 0, 1);
      base = Math.round(G * 0.6);
      speedBonus = Math.round(G * 0.4 * speed);
      p.streak += 1;
      streakBonus = p.streak >= 2 ? Math.min(p.streak - 1, 4) * Math.max(1, Math.round(G * 0.08)) : 0;
      delta = base + speedBonus + streakBonus;
      p.correct += 1; p.totalMs += ans.ms; kind = 'right'; stats.right++;
    } else if (ans) {
      p.streak = 0; delta = -Math.round(G * 0.7); kind = 'wrong'; stats.wrong++;
    } else {
      p.streak = 0; delta = -Math.round(G * 0.5); kind = 'missed'; stats.missed++;
    }
    p.bestStreak = Math.max(p.bestStreak, p.streak);
    p.credit = clamp(p.credit + delta, MIN_CREDIT, MAX_CREDIT);
    p.last = {
      q: g.qIndex, kind, choice: ans ? ans.choice : null, delta: p.credit - p.prevCredit,
      base, speedBonus, streakBonus, streak: p.streak, prevCredit: p.prevCredit, credit: p.credit,
    };
  }
  g.dist = dist; g.stats = stats;
  rankPlayers(g);
  g.phase = 'reveal';
  g.phaseEnd = g.auto ? Date.now() + REVEAL_MS : 0;
  push(g, true);
  if (g.auto) g.timer = setTimeout(() => toBoardOrFinal(g), REVEAL_MS);
}

function finishNow(g) {
  if (g.phase === 'final' || g.phase === 'lobby') return;
  if (g.phase === 'question') reveal(g);
  clearTimer(g); clearTimeout(g.deadlineTimer);
  g.phase = 'final'; g.phaseEnd = 0;
  push(g, true);
}

function toBoardOrFinal(g) {
  if (g.phase !== 'reveal') return;
  clearTimer(g);
  if (g.qIndex >= g.questions.length - 1) { finishNow(g); return; }
  g.phase = 'board';
  g.phaseEnd = g.auto ? Date.now() + BOARD_MS : 0;
  push(g, true);
  if (g.auto) g.timer = setTimeout(() => beginCountdown(g), BOARD_MS);
}

function rematch(g) {
  clearTimer(g); clearTimeout(g.deadlineTimer); g.startedAt = 0; g.deadline = 0;
  g.phase = 'lobby'; g.qIndex = -1; g.answers = new Map(); g.phaseEnd = 0; g.dist = null; g.stats = null;
  g.questions = pickQuestions(g);
  for (const p of g.players.values()) {
    Object.assign(p, { credit: START_CREDIT, prevCredit: START_CREDIT, streak: 0, bestStreak: 0, correct: 0, totalMs: 0, last: null });
  }
  rankPlayers(g);
  for (const p of g.players.values()) p.prevRank = p.rank;
  push(g, true);
}

function hostAction(g, body) {
  switch (body.action) {
    case 'start':
      if (g.phase !== 'lobby') return;
      if (g.players.size < 1) throw new Error('Wait for at least one player to join.');
      beginCountdown(g); return;
    case 'next':
      if (g.phase === 'lobby') { if (g.players.size < 1) throw new Error('Wait for at least one player.'); beginCountdown(g); }
      else if (g.phase === 'countdown') beginQuestion(g);
      else if (g.phase === 'question') reveal(g);
      else if (g.phase === 'reveal') toBoardOrFinal(g);
      else if (g.phase === 'board') beginCountdown(g);
      return;
    case 'end':
      finishNow(g); return;
    case 'music':
      g.musicOn = body.on === true || body.on === 'true'; push(g, true); return;
    case 'auto': {
      g.auto = body.on === true || body.on === 'true';
      if (g.phase === 'reveal' || g.phase === 'board') {
        clearTimer(g);
        if (g.auto) {
          const ms = g.phase === 'reveal' ? REVEAL_MS : BOARD_MS;
          g.phaseEnd = Date.now() + ms;
          g.timer = setTimeout(() => (g.phase === 'reveal' ? toBoardOrFinal(g) : beginCountdown(g)), ms);
        } else g.phaseEnd = 0;
      }
      push(g, true); return;
    }
    case 'rematch':
      if (g.phase === 'final') rematch(g); return;
    case 'kick': {
      const p = g.players.get(String(body.id));
      if (!p) return;
      for (const c of [...g.clients]) if (c.pid === p.id) { sendEvent(c, 'gone', { reason: 'kicked' }); try { c.res.end(); } catch (e) {} g.clients.delete(c); }
      g.players.delete(p.id); g.answers.delete(p.id);
      if (g.phase === 'question' && allAnswered(g)) { clearTimer(g); g.timer = setTimeout(() => reveal(g), 700); }
      push(g, true); return;
    }
    default: throw new Error('Unknown action.');
  }
}

// ---- HTTP ------------------------------------------------------------------
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 256 * 1024) { reject(new Error('Too large.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch (e) { reject(new Error('Bad JSON.')); }
    });
    req.on('error', reject);
  });
}

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function lanUrls() {
  const out = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const n of nets[name] || []) {
      if (n.family === 'IPv4' && !n.internal) out.push('http://' + n.address + ':' + PORT);
    }
  }
  return out;
}

function getGame(pin) { return games.get(String(pin || '')); }

function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      const html = fs.readFileSync(INDEX);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
      return res.end(html);
    }
    if (req.method === 'GET' && p === '/healthz') return json(res, 200, { ok: true, games: games.size });
    if (req.method === 'GET' && p === '/api/info') return json(res, 200, { lan: lanUrls() });

    if (req.method === 'GET' && p === '/api/check') {
      const g = getGame(url.searchParams.get('pin'));
      if (!g) return json(res, 404, { error: 'No game with that PIN. Check the number on the host screen.' });
      return json(res, 200, { ok: true, title: g.title, phase: g.phase, players: g.players.size });
    }

    if (req.method === 'GET' && p === '/api/events') {
      const g = getGame(url.searchParams.get('pin'));
      const role = url.searchParams.get('role');
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive', 'X-Accel-Buffering': 'no',
      });
      res.write('retry: 1500\n\n');
      if (!g) { sendEvent({ res }, 'gone', { reason: 'nogame' }); return res.end(); }
      let client;
      if (role === 'host') {
        if (!safeEq(url.searchParams.get('token') || '', g.hostToken)) { sendEvent({ res }, 'gone', { reason: 'auth' }); return res.end(); }
        client = { res, role: 'host' };
      } else {
        const pl = g.players.get(url.searchParams.get('id') || '');
        if (!pl || !safeEq(url.searchParams.get('token') || '', pl.token)) { sendEvent({ res }, 'gone', { reason: 'auth' }); return res.end(); }
        client = { res, role: 'player', pid: pl.id };
        pl.conns += 1;
      }
      g.clients.add(client);
      sendState(g, client);
      if (client.role === 'player') push(g, false); // let host see "connected"
      req.on('close', () => {
        g.clients.delete(client);
        if (client.pid) {
          const pl = g.players.get(client.pid);
          if (pl) pl.conns = Math.max(0, pl.conns - 1);
          push(g, false);
        }
      });
      return;
    }

    if (req.method === 'POST') {
      const body = await readJson(req);

      if (p === '/api/create') {
        if (games.size >= MAX_GAMES) return json(res, 503, { error: 'Server is full, try again later.' });
        const title = clean(body.title, 60);
        if (!title) return json(res, 400, { error: 'Give your game a title.' });
        const defaultTime = clamp(parseInt(body.defaultTime, 10) || 8, 5, 120);
        const pool = validateQuestions(body.questions, defaultTime);
        const count = clamp(parseInt(body.count, 10) || pool.length, 1, pool.length);
        const maxMs = clamp(parseInt(body.maxSeconds, 10) || 120, 30, 600) * 1000;
        const pin = makePin();
        if (!pin) return json(res, 503, { error: 'Could not allocate a PIN.' });
        const g = {
          pin, title, pool, count, shuffle: body.shuffle === true, questions: [], musicOn: body.musicOn !== false,
          hostToken: rid(16), phase: 'lobby', qIndex: -1,
          players: new Map(), answers: new Map(), clients: new Set(), timer: null, pushTimer: null,
          maxMs, auto: body.auto !== false, startedAt: 0, deadline: 0, deadlineTimer: null,
          phaseStart: 0, phaseEnd: 0, dist: null, stats: null, createdAt: Date.now(), lastActive: Date.now(),
        };
        g.questions = pickQuestions(g);
        games.set(pin, g);
        return json(res, 200, { pin, hostToken: g.hostToken });
      }

      if (p === '/api/join') {
        const g = getGame(body.pin);
        if (!g) return json(res, 404, { error: 'No game with that PIN.' });
        if (g.players.size >= MAX_PLAYERS) return json(res, 403, { error: 'This game is full.' });
        let name = clean(body.name, 14);
        if (!name) return json(res, 400, { error: 'Pick a nickname.' });
        const base = name; let n = 2;
        const taken = () => [...g.players.values()].some((x) => x.name.toLowerCase() === name.toLowerCase());
        while (taken()) name = base.slice(0, 11) + ' ' + n++;
        const emoji = clean(body.emoji, 8) || '🙂';
        const pl = {
          id: rid(6), token: rid(16), name, emoji, credit: START_CREDIT, prevCredit: START_CREDIT,
          streak: 0, bestStreak: 0, correct: 0, totalMs: 0, rank: 0, prevRank: 0, conns: 0,
          joinedAt: Date.now(), last: null,
        };
        g.players.set(pl.id, pl);
        rankPlayers(g); pl.prevRank = pl.rank;
        push(g, true);
        return json(res, 200, { id: pl.id, token: pl.token, name: pl.name, emoji: pl.emoji, title: g.title });
      }

      if (p === '/api/answer') {
        const g = getGame(body.pin);
        if (!g) return json(res, 404, { error: 'Game ended.' });
        const pl = g.players.get(String(body.id || ''));
        if (!pl || !safeEq(String(body.token || ''), pl.token)) return json(res, 403, { error: 'Not allowed.' });
        const q = g.questions[g.qIndex];
        const choice = parseInt(body.choice, 10);
        if (g.phase !== 'question' || !q || body.q !== g.qIndex) return json(res, 409, { error: 'Too late!' });
        if (!Number.isInteger(choice) || choice < 0 || choice >= q.options.length) return json(res, 400, { error: 'Bad choice.' });
        if (g.answers.has(pl.id)) return json(res, 200, { ok: true, dup: true });
        g.answers.set(pl.id, { choice, ms: Math.max(0, Date.now() - g.phaseStart) });
        if (allAnswered(g)) { clearTimer(g); g.timer = setTimeout(() => reveal(g), 700); }
        push(g, false);
        return json(res, 200, { ok: true });
      }

      if (p === '/api/host') {
        const g = getGame(body.pin);
        if (!g) return json(res, 404, { error: 'Game not found.' });
        if (!safeEq(String(body.token || ''), g.hostToken)) return json(res, 403, { error: 'Not allowed.' });
        hostAction(g, body);
        return json(res, 200, { ok: true });
      }

      if (p === '/api/close') {
        const g = getGame(body.pin);
        if (g && safeEq(String(body.token || ''), g.hostToken)) closeGame(g, 'closed');
        return json(res, 200, { ok: true });
      }
    }
    json(res, 404, { error: 'Not found.' });
  } catch (e) {
    if (!res.headersSent) json(res, 400, { error: e.message || 'Bad request.' });
    else try { res.end(); } catch (_) {}
  }
}

function closeGame(g, reason) {
  clearTimer(g); clearTimeout(g.deadlineTimer); clearTimeout(g.pushTimer);
  for (const c of g.clients) { sendEvent(c, 'gone', { reason }); try { c.res.end(); } catch (e) {} }
  g.clients.clear();
  games.delete(g.pin);
}

setInterval(() => {
  const now = Date.now();
  for (const g of games.values()) if (now - g.lastActive > IDLE_GAME_MS) closeGame(g, 'idle');
}, 10 * 60 * 1000).unref();

setInterval(() => {
  for (const g of games.values()) for (const c of g.clients) { try { c.res.write(': ping\n\n'); } catch (e) {} }
}, 15000).unref();

const server = http.createServer(handle);
server.keepAliveTimeout = 65000;
server.listen(PORT, HOST, () => {
  console.log('\n  💳  CREDIT CLASH is live!\n');
  console.log('  Host on this computer:  http://localhost:' + PORT);
  const lan = lanUrls();
  if (lan.length) console.log('  Players on your Wi-Fi:  ' + lan.join('   '));
  console.log('\n  (Deploy the two files to Render / Railway / Replit for a public link.)\n');
});
