const express = require('express');
const http = require('http');
const crypto = require('crypto');
const { Server } = require('socket.io');
const Database = require('better-sqlite3');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');

const PORT = process.env.PORT || 3001;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'photoquiz';
const MAX_UPLOAD_MB = parseInt(process.env.MAX_UPLOAD_MB, 10) || 5; // per-file upload limit (env-overridable)
// Proxies in front of Express (reverse proxy / load balancer, optional host nginx, docker bridge) live on
// private/loopback ranges. Trusting those ranges makes req.ip = first public hop in X-Forwarded-For.
// Override with TRUST_PROXY (e.g. "1", "2", or a comma list of IPs/CIDRs) if topology changes.
const TRUST_PROXY = process.env.TRUST_PROXY || 'loopback, linklocal, uniquelocal';
const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim())
  : null; // null = allow all

// --- Database ---
const db = new Database(path.join(__dirname, 'data', 'quiz.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS session (
    id INTEGER PRIMARY KEY,
    state TEXT DEFAULT 'lobby',
    current_photo_index INTEGER DEFAULT 0,
    game_url TEXT DEFAULT '',
    auto_purge_days INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS authors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS photos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    author_id INTEGER,
    filename TEXT NOT NULL,
    display_order INTEGER DEFAULT 0,
    FOREIGN KEY (author_id) REFERENCES authors(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS players (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    score INTEGER DEFAULT 0,
    last_seen DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS votes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    player_id TEXT,
    photo_id INTEGER,
    voted_for_author_id INTEGER,
    is_correct INTEGER DEFAULT 0,
    points INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(player_id, photo_id)
  );

  CREATE TABLE IF NOT EXISTS game_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    total_photos INTEGER DEFAULT 0,
    total_players INTEGER DEFAULT 0,
    finished_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS game_history_players (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    game_id INTEGER NOT NULL,
    player_name TEXT NOT NULL,
    score INTEGER DEFAULT 0,
    correct_votes INTEGER DEFAULT 0,
    total_votes INTEGER DEFAULT 0,
    position INTEGER DEFAULT 0,
    FOREIGN KEY (game_id) REFERENCES game_history(id) ON DELETE CASCADE
  );
`);

// Ensure session row exists
const sessionRow = db.prepare('SELECT id FROM session WHERE id = 1').get();
if (!sessionRow) {
  db.prepare('INSERT INTO session (id, state, current_photo_index, game_url, auto_purge_days) VALUES (1, ?, 0, ?, 0)').run('lobby', '');
}

// Migration: add auto_purge_days column if missing (existing DBs)
try {
  db.prepare('SELECT auto_purge_days FROM session LIMIT 1').get();
} catch {
  db.exec('ALTER TABLE session ADD COLUMN auto_purge_days INTEGER DEFAULT 0');
}

// Migration: archived flag (prevents archiving the same game twice, e.g. finish + reset)
try {
  db.prepare('SELECT archived FROM session LIMIT 1').get();
} catch {
  db.exec('ALTER TABLE session ADD COLUMN archived INTEGER DEFAULT 0');
}

// Migration: visual theme (purely cosmetic)
try {
  db.prepare('SELECT theme FROM session LIMIT 1').get();
} catch {
  db.exec("ALTER TABLE session ADD COLUMN theme TEXT DEFAULT 'none'");
}
// Migration: automatic advance settings (auto_mode 0 = manual, the default)
for (const [col, def] of [['auto_mode', 0], ['auto_delay_s', 3], ['auto_timeout_s', 60]]) {
  try { db.prepare(`SELECT ${col} FROM session LIMIT 1`).get(); }
  catch { db.exec(`ALTER TABLE session ADD COLUMN ${col} INTEGER DEFAULT ${def}`); }
}
// Migration: game mode + persisted item sequence (questions feature). 'photos' = original behaviour.
try { db.prepare('SELECT mode FROM session LIMIT 1').get(); }
catch { db.exec("ALTER TABLE session ADD COLUMN mode TEXT DEFAULT 'photos'"); }
try { db.prepare('SELECT item_sequence FROM session LIMIT 1').get(); }
catch { db.exec("ALTER TABLE session ADD COLUMN item_sequence TEXT DEFAULT ''"); }

// Question batches (prepared in advance, reusable: never deleted by reset/purge)
db.exec(`
  CREATE TABLE IF NOT EXISTS question_batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id INTEGER NOT NULL,
    text TEXT NOT NULL,
    options TEXT NOT NULL,
    correct_index INTEGER NOT NULL,
    display_order INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS question_votes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    player_id TEXT,
    question_id INTEGER,
    option_index INTEGER,
    is_correct INTEGER DEFAULT 0,
    points INTEGER DEFAULT 0,
    UNIQUE(player_id, question_id)
  );
`);
const GAME_MODES = ['photos', 'mixed', 'questions'];
// Points per round (photo or question): the only place where the default and the limits live
const POINTS = { DEFAULT: 3, MIN: 1, MAX: 10 };
const isValidPoints = (v) => Number.isInteger(v) && v >= POINTS.MIN && v <= POINTS.MAX;
const POINTS_ERROR = `Los puntos deben ser un entero entre ${POINTS.MIN} y ${POINTS.MAX}`;
// Speed mode (optional, per game): a correct answer earns from 100 % to 50 % of the base points
const SPEED_WINDOW = { DEFAULT: 20, MIN: 5, MAX: 120 }; // seconds
function speedPoints(base, elapsedMs, windowS) {
  const t = Math.min(Math.max(0, elapsedMs) / 1000, windowS);
  return Math.max(1, Math.round(base * (1 - 0.5 * t / windowS)));
}

// Migration: points per photo/question, speed mode, round start time (persisted, survives a restart)
function addColumnIfMissing(table, col, def) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
addColumnIfMissing('photos', 'points', `INTEGER DEFAULT ${POINTS.DEFAULT}`);
addColumnIfMissing('questions', 'points', `INTEGER DEFAULT ${POINTS.DEFAULT}`);
addColumnIfMissing('votes', 'elapsed_ms', 'INTEGER');          // ms from round start to the vote (server clock)
addColumnIfMissing('question_votes', 'elapsed_ms', 'INTEGER');
addColumnIfMissing('session', 'speed_mode', 'INTEGER DEFAULT 0');
addColumnIfMissing('session', 'speed_window', `INTEGER DEFAULT ${SPEED_WINDOW.DEFAULT}`);
addColumnIfMissing('session', 'round_started_at', 'INTEGER DEFAULT 0'); // epoch ms
addColumnIfMissing('session', 'photo_points', "TEXT DEFAULT ''");      // {photoId: points} frozen at start
// Settings: default points for new photos / new questions (the 1-10 limits stay constant). Like the other
// settings they live in the session row, which reset, purge and auto-purge update but never delete.
addColumnIfMissing('session', 'default_photo_points', `INTEGER DEFAULT ${POINTS.DEFAULT}`);
addColumnIfMissing('session', 'default_question_points', `INTEGER DEFAULT ${POINTS.DEFAULT}`);
// Final podium: steps revealed so far (0 = none; total+1 = full ranking shown) and rounds actually played
// when the game finished (an early finish while playing doesn't count the unrevealed round).
addColumnIfMissing('session', 'podium_step', 'INTEGER DEFAULT 0');
addColumnIfMissing('session', 'played_items', 'INTEGER DEFAULT 0');
// Shareable gallery links: random token, 7-day expiry, revocable. The snapshot (photo, author, points and the
// top 3) is taken when the link is created, so a later reset doesn't change it; the photo FILES are read live,
// so once they are gone (Borrar datos, auto-purge, photo deleted) the gallery is no longer available.
db.exec(`CREATE TABLE IF NOT EXISTS gallery_links (
  token TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked INTEGER DEFAULT 0,
  snapshot TEXT NOT NULL
)`);
const GALLERY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// Emoji reactions from the phones to the TV (never stored). Only while revealing / ranking / podium.
addColumnIfMissing('session', 'reactions_enabled', 'INTEGER DEFAULT 1');
// Reactions: a fixed set plus the active theme's set (the theme can change live)
const REACTIONS_BASE = ['😂', '😮', '😍', '👏', '🙈', '📸', '😭', '🤦'];
const REACTIONS_THEME = { navidad: ['🎄', '🎅', '🎁', '⛄'], halloween: ['🎃', '👻', '🦇', '🕷️'], none: [] };
const reactionList = (session) => [...REACTIONS_BASE, ...(REACTIONS_THEME[session.theme] || [])];
const REACTION_PLAYER_MS = 1500;  // at most one reaction per player every 1.5 s
const REACTION_GLOBAL_PER_S = 10; // and at most 10 per second to the TV, all players together
const reactionsOpen = (session) => session.state === 'revealed' || session.state === 'finished';
// TV sound effects (synthesised in the browser): on/off and their own volume, separate from the music
addColumnIfMissing('session', 'sfx_enabled', 'INTEGER DEFAULT 1');
// Tie-break by speed: equal points -> lower average answer time over the player's hits goes first (a setting:
// survives reset and Borrar datos, like the others)
addColumnIfMissing('session', 'speed_tiebreak', 'INTEGER DEFAULT 1');
addColumnIfMissing('game_history_players', 'tiebreak', 'INTEGER DEFAULT 0');
addColumnIfMissing('session', 'sfx_volume', 'INTEGER DEFAULT 60'); // 0..100
const sfxInfo = (session) => ({ enabled: !!session.sfx_enabled, volume: session.sfx_volume ?? 60 });
const reactionsInfo = (session) => ({ enabled: !!session.reactions_enabled, open: reactionsOpen(session), emojis: reactionList(session) });
const pointsDefaults = (session = stmts.getSession.get()) => ({
  photo: session.default_photo_points ?? POINTS.DEFAULT,
  question: session.default_question_points ?? POINTS.DEFAULT,
});

const AUTO_DELAY_RANGE = [1, 10];     // seconds between reveal and next photo
const AUTO_TIMEOUT_RANGE = [10, 600]; // safety net: max seconds per photo before forced reveal

// Merged players: a browser that still holds a merged (deleted) playerId is redirected to
// the player it was merged into, so the duplicate never comes back on reconnect.
db.exec(`CREATE TABLE IF NOT EXISTS player_aliases (
  old_id TEXT PRIMARY KEY,
  target_id TEXT NOT NULL
)`);
const THEMES = ['none', 'halloween', 'navidad'];
// Background music for the TV view only. MP3s are dropped by the operator in ./audio
// (bind-mounted in docker-compose); none are shipped with the repo.
const AUDIO_DIR = path.join(__dirname, 'audio');
const THEME_TRACK = { none: 'ambient.mp3', halloween: 'halloween.mp3', navidad: 'navidad.mp3' };
// URL of the track for a theme: the theme's own MP3 if present, otherwise ambient.mp3 as the
// common fallback, otherwise null (client then requests nothing).
function trackExists(file) {
  try { return fs.statSync(path.join(AUDIO_DIR, file)).isFile(); } catch { return false; }
}
function musicUrl(theme) {
  const candidates = [THEME_TRACK[theme] || THEME_TRACK.none, THEME_TRACK.none];
  const file = candidates.find(trackExists);
  return file ? `/audio/${file}` : null;
}

// Silent stretches inside a track (long gaps between songs, silent tails): the TV skips them so the music never
// goes quiet for more than ~1 s (navidad.mp3 had a 2-minute silent gap). Found with ffmpeg's silencedetect in the
// background, once per file version (name + size + mtime), kept in memory. No ffmpeg or a failed scan: no skips.
const MUSIC_SILENCE = { noiseDb: -40, minSeconds: 1 };
const musicGapCache = new Map(); // file -> { key, gaps: [[start, end], ...] | null (scanning) }
function musicGaps(file) {
  let st;
  try { st = fs.statSync(path.join(AUDIO_DIR, file)); } catch { return []; }
  const key = `${st.size}:${st.mtimeMs}`;
  const hit = musicGapCache.get(file);
  if (hit && hit.key === key) return hit.gaps || [];
  musicGapCache.set(file, { key, gaps: null });
  const { execFile } = require('child_process');
  execFile('ffmpeg', ['-hide_banner', '-nostats', '-i', path.join(AUDIO_DIR, file), '-vn',
    '-af', `silencedetect=n=${MUSIC_SILENCE.noiseDb}dB:d=${MUSIC_SILENCE.minSeconds}`, '-f', 'null', '-'],
  { maxBuffer: 16 * 1024 * 1024, timeout: 120000 }, (err, _out, stderr) => {
    const cur = musicGapCache.get(file);
    if (!cur || cur.key !== key) return;
    if (err && !stderr) {
      cur.gaps = [];
      console.log(`Música: no se pudo analizar ${file} (${err.code === 'ENOENT' ? 'ffmpeg no instalado' : err.message}); sin saltos de silencio`);
      return;
    }
    const gaps = [];
    let start = null;
    for (const m of String(stderr).matchAll(/silence_(start|end): (-?[\d.]+)/g)) {
      const t = Math.max(0, parseFloat(m[2]));
      if (m[1] === 'start') start = t;
      else if (start !== null) { gaps.push([+start.toFixed(2), +t.toFixed(2)]); start = null; }
    }
    if (start !== null) gaps.push([+start.toFixed(2), null]); // silent until the end of the track
    cur.gaps = gaps;
    console.log(`Música: ${file} analizada, ${gaps.length} tramo(s) de silencio que la TV salta`);
  });
  return [];
}

// --- Helper: archive current game to history ---
function archiveGame() {
  const flag = db.prepare('SELECT archived FROM session WHERE id = 1').get();
  if (flag && flag.archived) return null;

  const players = rankedPlayers(); // final order and dense place (speed tie-break when on)
  const items = getItems(); // photos mode: all photos, as before

  // Only archive if there were players and rounds (a real game happened)
  if (players.length === 0 || items.length === 0) return null;

  // Check if any votes/answers exist (game was actually played)
  const voteCount = db.prepare('SELECT (SELECT COUNT(*) FROM votes) + (SELECT COUNT(*) FROM question_votes) as cnt').get().cnt;
  if (voteCount === 0) return null;

  const archiveTransaction = db.transaction(() => {
    const result = db.prepare(
      'INSERT INTO game_history (total_photos, total_players) VALUES (?, ?)'
    ).run(items.length, players.length);

    const gameId = result.lastInsertRowid;

    const insertPlayer = db.prepare(
      'INSERT INTO game_history_players (game_id, player_name, score, correct_votes, total_votes, position, tiebreak) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );

    players.forEach((player, index) => {
      const correctVotes = db.prepare(
        'SELECT (SELECT COUNT(*) FROM votes WHERE player_id = @pid AND is_correct = 1) + (SELECT COUNT(*) FROM question_votes WHERE player_id = @pid AND is_correct = 1) as cnt'
      ).get({ pid: player.id }).cnt;
      const totalVotes = db.prepare(
        'SELECT (SELECT COUNT(*) FROM votes WHERE player_id = @pid) + (SELECT COUNT(*) FROM question_votes WHERE player_id = @pid) as cnt'
      ).get({ pid: player.id }).cnt;

      insertPlayer.run(gameId, player.name, player.score, correctVotes, totalVotes, player.place || index + 1, player.tiebreak ? 1 : 0);
    });
    db.prepare('UPDATE session SET archived = 1 WHERE id = 1').run();

    return gameId;
  });

  const gameId = archiveTransaction();
  if (gameId) {
    console.log(`[Archive] Game #${gameId} archived: ${players.length} players, ${items.length} rounds`);
  }
  return gameId;
}

// --- Helper: purge all data (photos on disk + DB) ---
// includeHistory: if true, also deletes game_history tables
function purgeAllData(includeHistory = false) {
  // Archive current game before purging (if there's data worth archiving)
  archiveGame();

  const photosDir = path.join(__dirname, 'photos');
  // Delete all photo files
  if (fs.existsSync(photosDir)) {
    for (const file of fs.readdirSync(photosDir)) {
      const filePath = path.join(photosDir, file);
      if (fs.statSync(filePath).isFile()) {
        fs.unlinkSync(filePath);
      }
    }
  }
  // Clear DB tables
  const purgeTransaction = db.transaction(() => {
    db.prepare('DELETE FROM votes').run();
    db.prepare('DELETE FROM question_votes').run(); // question batches are kept
    db.prepare('DELETE FROM photos').run();
    db.prepare('DELETE FROM authors').run();
    db.prepare('DELETE FROM players').run();
    db.prepare('DELETE FROM player_aliases').run();
    db.prepare('DELETE FROM gallery_links').run(); // their photos are gone
    db.prepare("UPDATE session SET state = ?, current_photo_index = 0, mode = 'photos', item_sequence = '', podium_step = 0, played_items = 0 WHERE id = 1").run('lobby');
    if (includeHistory) {
      db.prepare('DELETE FROM game_history_players').run();
      db.prepare('DELETE FROM game_history').run();
    }
  });
  purgeTransaction();
  console.log(`[Purge] All data purged successfully${includeHistory ? ' (including history)' : ' (history preserved)'}`);
}

// --- Auto-purge: periodic check (every hour + on startup) ---
function checkAutoPurge() {
  const session = db.prepare('SELECT auto_purge_days, created_at FROM session WHERE id = 1').get();
  if (session && session.auto_purge_days > 0) {
    const createdAt = new Date(session.created_at);
    const now = new Date();
    const diffDays = (now - createdAt) / (1000 * 60 * 60 * 24);
    if (diffDays >= session.auto_purge_days) {
      const st = db.prepare('SELECT state FROM session WHERE id = 1').get().state;
      if (st === 'playing' || st === 'revealed') {
        console.warn(`[Auto-purge] SKIPPED: data is ${Math.floor(diffDays)} days old but a game is in progress (state=${st}).`);
        return;
      }
      const counts = db.prepare('SELECT (SELECT COUNT(*) FROM photos) p, (SELECT COUNT(*) FROM authors) a, (SELECT COUNT(*) FROM players) pl').get();
      console.warn(`[Auto-purge] *** ABOUT TO DELETE ALL GAME DATA *** age=${Math.floor(diffDays)}d limit=${session.auto_purge_days}d -> ${counts.p} photos, ${counts.a} authors, ${counts.pl} players (history kept). Disable in Admin > Ajustes.`);
      purgeAllData();
      db.prepare('UPDATE session SET created_at = CURRENT_TIMESTAMP WHERE id = 1').run();
    }
  }
}
{
  const ap = db.prepare('SELECT auto_purge_days FROM session WHERE id = 1').get().auto_purge_days;
  console.log(ap > 0 ? `[Auto-purge] ENABLED: data older than ${ap} days will be deleted (checked hourly)` : '[Auto-purge] disabled');
}
checkAutoPurge(); // Run on startup
setInterval(checkAutoPurge, 60 * 60 * 1000); // Check every hour

// --- Prepared statements ---
const stmts = {
  getSession: db.prepare('SELECT * FROM session WHERE id = 1'),
  updateState: db.prepare('UPDATE session SET state = ? WHERE id = 1'),
  updatePhotoIndex: db.prepare('UPDATE session SET current_photo_index = ? WHERE id = 1'),
  updateGameUrl: db.prepare('UPDATE session SET game_url = ? WHERE id = 1'),

  getAuthors: db.prepare('SELECT * FROM authors ORDER BY name'),
  addAuthor: db.prepare('INSERT INTO authors (name) VALUES (?)'),
  deleteAuthor: db.prepare('DELETE FROM authors WHERE id = ?'),

  getPhotos: db.prepare('SELECT * FROM photos ORDER BY display_order'),
  getPhotosByAuthor: db.prepare('SELECT * FROM photos WHERE author_id = ?'),
  addPhoto: db.prepare('INSERT INTO photos (author_id, filename, display_order, points) VALUES (?, ?, ?, ?)'),
  deletePhoto: db.prepare('DELETE FROM photos WHERE id = ?'),
  getPhotoById: db.prepare('SELECT * FROM photos WHERE id = ?'),
  randomizePhotos: db.prepare('UPDATE photos SET display_order = ? WHERE id = ?'),

  getPlayers: db.prepare('SELECT * FROM players ORDER BY score DESC, name'),
  upsertPlayer: db.prepare('INSERT INTO players (id, name, score, last_seen) VALUES (?, ?, 0, CURRENT_TIMESTAMP) ON CONFLICT(id) DO UPDATE SET name = excluded.name, last_seen = CURRENT_TIMESTAMP'),
  updatePlayerScore: db.prepare('UPDATE players SET score = score + ? WHERE id = ?'),
  updatePlayerSeen: db.prepare('UPDATE players SET last_seen = CURRENT_TIMESTAMP WHERE id = ?'),
  deleteAllPlayers: db.prepare('DELETE FROM players'),

  addVote: db.prepare('INSERT INTO votes (player_id, photo_id, voted_for_author_id, is_correct, points, elapsed_ms) VALUES (?, ?, ?, ?, 0, ?)'),
  getVotesForPhoto: db.prepare('SELECT * FROM votes WHERE photo_id = ?'),
  hasVoted: db.prepare('SELECT id FROM votes WHERE player_id = ? AND photo_id = ?'),
  deleteAllVotes: db.prepare('DELETE FROM votes'),

  resetSession: db.prepare("UPDATE session SET state = ?, current_photo_index = 0, mode = 'photos', item_sequence = '', speed_mode = 0, round_started_at = 0, photo_points = '', podium_step = 0, played_items = 0 WHERE id = 1"),
  deleteAllPhotos: db.prepare('DELETE FROM photos'),
  deleteAllAuthors: db.prepare('DELETE FROM authors'),

  getBatches: db.prepare('SELECT * FROM question_batches ORDER BY id'),
  getBatch: db.prepare('SELECT * FROM question_batches WHERE id = ?'),
  getQuestionsByBatch: db.prepare('SELECT * FROM questions WHERE batch_id = ? ORDER BY display_order, id'),
  getQuestion: db.prepare('SELECT * FROM questions WHERE id = ?'),
  addQVote: db.prepare('INSERT INTO question_votes (player_id, question_id, option_index, is_correct, points, elapsed_ms) VALUES (?, ?, ?, ?, 0, ?)'),
  getQVotes: db.prepare('SELECT * FROM question_votes WHERE question_id = ?'),
  hasAnswered: db.prepare('SELECT id FROM question_votes WHERE player_id = ? AND question_id = ?'),
};

// --- Game items (photo or question rounds) ---
// Mode 'photos' (default, original behaviour): the sequence is simply the photos in display_order.
// Other modes: the sequence is persisted in session.item_sequence when the game starts. Questions are
// stored as a snapshot (text, options, correct answer), so editing a batch mid-game changes nothing.
// session.current_photo_index is the index of the current item in this sequence.
// Points: each item carries the base points of its round, frozen when the game starts (questions in
// the snapshot, photos in session.photo_points, all modes), so what the screens show before answering
// is what gets awarded even if points are edited mid-game. Older snapshots fall back to the default.
function getItems(session = stmts.getSession.get()) {
  const photos = stmts.getPhotos.all();
  let frozen = {};
  try { frozen = JSON.parse(session.photo_points || '{}') || {}; } catch {}
  const photoItem = (p) => ({ type: 'photo', id: p.id, photo: p, points: frozen[p.id] ?? p.points ?? POINTS.DEFAULT });
  if (session.mode !== 'mixed' && session.mode !== 'questions') return photos.map(photoItem);
  let seq = [];
  try { seq = JSON.parse(session.item_sequence || '[]'); } catch {}
  const byId = new Map(photos.map(p => [p.id, p]));
  return seq.map(it => it.type === 'question'
    ? { type: 'question', id: it.id, question: it, points: it.points ?? POINTS.DEFAULT }
    : (byId.has(it.id) ? photoItem(byId.get(it.id)) : null)).filter(Boolean);
}
// Points awarded for one vote/answer of the given item (0 if wrong; speed mode scales by server time)
function awardedPoints(correct, item, session, elapsedMs) {
  if (!correct) return 0;
  return session.speed_mode ? speedPoints(item.points, elapsedMs ?? 0, session.speed_window) : item.points;
}
// Elapsed ms since the current round started (server clock; 0 if unknown)
const roundElapsed = (session) => session.round_started_at ? Date.now() - session.round_started_at : 0;
const itemKey = (item) => item ? `${item.type}:${item.id}` : null;
// Public view of a question: NEVER includes the correct answer
const publicQuestion = (q) => ({ id: q.id, text: q.text, options: q.options });
function questionCounts(q, votes) {
  const counts = q.options.map(() => 0);
  for (const v of votes) if (counts[v.option_index] !== undefined) counts[v.option_index]++;
  return counts;
}

// --- Per-player stats over the REVEALED rounds (streak, hits): always derived from the stored answers, so
// they survive reconnects, reloads and player merges, and never move before a reveal. ---
function revealedRounds(session, items) {
  const n = session.state === 'playing' ? session.current_photo_index
    : session.state === 'revealed' ? session.current_photo_index + 1
    : session.state === 'finished' ? (session.played_items || 0) : 0;
  return items.slice(0, n);
}
function playerStats(session = stmts.getSession.get(), items = getItems(session)) {
  const rounds = revealedRounds(session, items);
  const hits = new Map(); // itemKey -> Set(playerId) of correct answers
  const add = (k, pid) => { if (!hits.has(k)) hits.set(k, new Set()); hits.get(k).add(pid); };
  for (const v of db.prepare('SELECT player_id, photo_id FROM votes WHERE is_correct = 1').all()) add(`photo:${v.photo_id}`, v.player_id);
  for (const v of db.prepare('SELECT player_id, question_id FROM question_votes WHERE is_correct = 1').all()) add(`question:${v.question_id}`, v.player_id);
  const byPlayer = {};
  for (const p of stmts.getPlayers.all()) {
    const st = { streak: 0, maxStreak: 0, correct: 0, photoCorrect: 0, questionCorrect: 0 };
    for (const it of rounds) {
      if (hits.get(itemKey(it))?.has(p.id)) { // a miss or no answer breaks the streak
        st.streak++; st.correct++;
        st.maxStreak = Math.max(st.maxStreak, st.streak);
        if (it.type === 'photo') st.photoCorrect++; else st.questionCorrect++;
      } else st.streak = 0;
    }
    byPlayer[p.id] = st;
  }
  return {
    byPlayer,
    rounds: rounds.length,
    photoRounds: rounds.filter(it => it.type === 'photo').length,
    questionRounds: rounds.filter(it => it.type === 'question').length,
  };
}
// Streaks shown next to the names (from 2 consecutive hits on)
function visibleStreaks(stats) {
  return Object.fromEntries(Object.entries(stats.byPlayer).filter(([, st]) => st.streak >= 2).map(([id, st]) => [id, st.streak]));
}

// --- Ranking with the speed tie-break ---
// Average elapsed_ms of each player's correct answers (photos and questions) over the revealed rounds.
function hitTimes(session, items = getItems(session)) {
  const keys = new Set(revealedRounds(session, items).map(itemKey));
  const acc = {};
  const add = (pid, k, ms) => {
    if (!keys.has(k) || ms === null || ms === undefined) return;
    const a = acc[pid] || (acc[pid] = { sum: 0, n: 0 });
    a.sum += ms; a.n++;
  };
  for (const v of db.prepare('SELECT player_id, photo_id, elapsed_ms FROM votes WHERE is_correct = 1').all()) add(v.player_id, `photo:${v.photo_id}`, v.elapsed_ms);
  for (const v of db.prepare('SELECT player_id, question_id, elapsed_ms FROM question_votes WHERE is_correct = 1').all()) add(v.player_id, `question:${v.question_id}`, v.elapsed_ms);
  return Object.fromEntries(Object.entries(acc).map(([pid, a]) => [pid, Math.round(a.sum / a.n)]));
}
// Players in final order with their dense place. Tie-break on: equal points are ordered by average hit time
// (no hits = behind); equal points AND equal time share the place. tiebreak: true when the place was decided by
// speed (someone else has the same points but another place). Off: points only, as before.
function rankedPlayers(session = stmts.getSession.get()) {
  const players = stmts.getPlayers.all(); // score DESC, name
  const on = !!session.speed_tiebreak;
  const times = on ? hitTimes(session) : {};
  const t = (p) => (times[p.id] === undefined ? Infinity : times[p.id]);
  const cmpTime = (a, b) => (t(a) === t(b) ? 0 : t(a) < t(b) ? -1 : 1);
  if (on) players.sort((a, b) => b.score - a.score || cmpTime(a, b) || a.name.localeCompare(b.name));
  let place = 0, prev = null;
  for (const p of players) {
    if (!prev || prev.score !== p.score || (on && cmpTime(prev, p) !== 0)) place++;
    p.place = place;
    prev = p;
  }
  for (const p of players) p.tiebreak = on && players.some(o => o.score === p.score && o.place !== p.place);
  return players;
}

// --- Final podium (step by step, no spoilers) ---
// Players are grouped by score (ties share a step). Places are dense: 1st, 2nd and 3rd step = the three
// highest distinct scores. Steps are revealed 3rd -> 2nd -> 1st; until the 1st is revealed nobody gets the
// scores (sockets and /api/state alike), and the steps not yet revealed are never sent.
const PODIUM_DRUMROLL_MS = 1500; // drumroll on the TV between "next place" and the place itself
function podiumGroups() {
  const groups = [];
  for (const p of rankedPlayers()) { // final order, dense places (speed tie-break when on)
    const g = groups[groups.length - 1];
    if (g && g.place === p.place) g.players.push({ id: p.id, name: p.name });
    else groups.push({ place: p.place, score: p.score, tiebreak: p.tiebreak, players: [{ id: p.id, name: p.name }] });
  }
  return groups;
}
const podiumTotal = (groups = podiumGroups()) => Math.min(3, groups.length);
function podiumInfo(session) {
  if (session.state !== 'finished') return null;
  const groups = podiumGroups();
  const total = podiumTotal(groups);
  const step = Math.min(session.podium_step || 0, total + 1);
  return {
    step, total,
    revealed: groups.slice(0, total).filter(g => g.place > total - step),
    done: step >= total,        // 1st place revealed: scores are public again
    ranking: step > total,      // the full final ranking is on screen
    pending: !!podiumPending,   // drumroll in progress
  };
}
// Scores are hidden from the last round's reveal until the 1st place is revealed: that ranking IS the result
function scoresHidden(session, items) {
  if (session.state === 'finished') return (session.podium_step || 0) < podiumTotal();
  if (session.state === 'revealed') return session.current_photo_index >= (items || getItems(session)).length - 1;
  return false;
}
// Nothing that gives the order away: no score, place or tie-break flag; alphabetical
const hideScores = (players) => players.map(({ score, place, tiebreak, ...p }) => p).sort((a, b) => a.name.localeCompare(b.name));
let podiumPending = null; // timer of the step being announced (drumroll)

// --- Express + Socket.io ---
const app = express();
app.set('trust proxy', TRUST_PROXY);
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: ALLOWED_ORIGINS || '*' },
  maxHttpBufferSize: 1e6, // 1MB max for socket messages (no images!)
});

// --- Security Headers ---
app.use((req, res, next) => {
  res.set({
    'X-Frame-Options': 'SAMEORIGIN',
    'X-Content-Type-Options': 'nosniff',
    'X-XSS-Protection': '1; mode=block',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  });
  next();
});

app.use(express.json({ limit: '1mb' }));

// --- Rate Limiter (in-memory) ---
const rateLimitStore = new Map();
function rateLimit(key, maxRequests, windowMs) {
  const now = Date.now();
  const entry = rateLimitStore.get(key) || [];
  const filtered = entry.filter(t => now - t < windowMs);
  if (filtered.length >= maxRequests) return false;
  filtered.push(now);
  rateLimitStore.set(key, filtered);
  return true;
}
// Cleanup every 10 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, times] of rateLimitStore) {
    const filtered = times.filter(t => now - t < 3600000);
    if (filtered.length === 0) rateLimitStore.delete(key);
    else rateLimitStore.set(key, filtered);
  }
}, 600000);

function rateLimitMiddleware(prefix, maxRequests, windowMs) {
  return (req, res, next) => {
    const ip = req.ip || req.connection.remoteAddress;
    if (!rateLimit(`${prefix}:${ip}`, maxRequests, windowMs)) {
      return res.status(429).json({ error: 'Demasiadas peticiones. Inténtalo más tarde.' });
    }
    next();
  };
}

// --- Admin Auth ---
const adminTokens = new Set();

function generateAdminToken() {
  const token = crypto.randomBytes(32).toString('hex');
  adminTokens.add(token);
  return token;
}

function requireAdmin(req, res, next) {
  const token = req.headers['x-admin-token'];
  if (!token || !adminTokens.has(token)) {
    return res.status(401).json({ error: 'No autorizado' });
  }
  next();
}

// --- Input sanitization ---
function sanitize(str, maxLen = 100) {
  if (typeof str !== 'string') return '';
  return str.trim().replace(/<[^>]*>/g, '').substring(0, maxLen);
}

// Serve frontend (in production nginx does this, but useful for local/Docker-only mode)
app.use(express.static(path.join(__dirname, 'public')));

// Static files for photos (fallback — nginx should serve these directly)
app.use('/photos', express.static(path.join(__dirname, 'photos')));

// Background music (TV). Missing files get a plain 404, never the SPA index.html.
app.use('/audio', express.static(AUDIO_DIR));
app.use('/audio', (req, res) => res.status(404).end());
// Silent stretches of a track, for the TV to skip. ready: false while the scan runs (the TV asks again).
app.get('/api/music-gaps/:file', (req, res) => {
  const file = req.params.file;
  if (!Object.values(THEME_TRACK).includes(file) || !trackExists(file)) return res.status(404).json({ error: 'Pista no encontrada' });
  const gaps = musicGaps(file);
  const hit = musicGapCache.get(file);
  res.json({ ready: !!(hit && hit.gaps), gaps });
});
// Warm the scan so the first TV already gets the gaps
for (const f of new Set(Object.values(THEME_TRACK))) if (trackExists(f)) musicGaps(f);

// --- Multer for photo uploads ---
const storage = multer.diskStorage({
  destination: path.join(__dirname, 'photos'),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${uuidv4()}${ext}`);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const allowed = ['.jpg', '.jpeg', '.png', '.gif', '.webp'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowed.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Solo se permiten imágenes (jpg, png, gif, webp)'));
    }
  },
});

// --- Helper: get full game state ---
function getFullState() {
  const session = stmts.getSession.get();
  const authors = stmts.getAuthors.all();
  const photos = stmts.getPhotos.all();
  const players = rankedPlayers(session);
  const items = getItems(session);
  const item = items[session.current_photo_index] || null;

  const currentPhoto = item && item.type === 'photo' ? item.photo : null;
  let voteCounts = {};
  let totalVoters = 0;
  let question = null;
  let questionReveal;

  let roundAwards; // { playerId: points } of the current round, only once revealed
  if (item && item.type === 'question') {
    const qVotes = stmts.getQVotes.all(item.id);
    totalVoters = qVotes.length;
    if (session.state === 'revealed') roundAwards = Object.fromEntries(qVotes.map(v => [v.player_id, v.points]));
    question = publicQuestion(item.question);
    // Distribution and correct answer only once revealed
    if (session.state === 'revealed') questionReveal = { correctIndex: item.question.correctIndex, counts: questionCounts(item.question, qVotes) };
  }

  if (currentPhoto) {
    const votes = stmts.getVotesForPhoto.all(currentPhoto.id);
    totalVoters = votes.length;
    if (session.state === 'revealed') roundAwards = Object.fromEntries(votes.map(v => [v.player_id, v.points]));
    for (const v of votes) {
      voteCounts[v.voted_for_author_id] = (voteCounts[v.voted_for_author_id] || 0) + 1;
    }
  }

  const { item_sequence, ...publicSession } = session; // the sequence holds the answers: never sent
  const hidden = scoresHidden(session, items);
  return {
    scoresHidden: hidden,
    podium: podiumInfo(session),
    streaks: visibleStreaks(playerStats(session, items)),
    session: publicSession,
    mode: session.mode || 'photos',
    itemType: item ? item.type : null,
    itemIndex: session.current_photo_index,
    totalItems: items.length,
    question,
    questionReveal,
    roundPoints: item ? item.points : null,
    roundAwards,
    speedMode: !!session.speed_mode,
    speedWindow: session.speed_window,
    authors,
    photos: photos.map(p => ({
      ...p,
      url: `/photos/${p.filename}`,
    })),
    players: hidden ? hideScores(players) : players,
    currentPhoto: currentPhoto ? {
      ...currentPhoto,
      url: `/photos/${currentPhoto.filename}`,
    } : null,
    voteCounts,
    totalVoters,
    totalPhotos: photos.length,
  };
}

// Expected voters for the current photo = joined players online now ∪ players who already voted.
// (Using every player ever registered made the TV show phantom missing votes.)
function expectedVoters(votes) {
  const ids = new Set(connectedPlayers.keys());
  for (const v of votes) ids.add(v.player_id);
  return ids.size;
}

// Name of the current photo's author, only once revealed (never leaks the answer while playing)
function revealedAuthorName(state) {
  if (state.session.state !== 'revealed' || !state.currentPhoto) return undefined;
  const author = state.authors.find(a => a.id === state.currentPhoto.author_id);
  return author ? author.name : 'Desconocido';
}

// Single source for the state_update payload. Includes the author list so every client
// (TV/player that connected before authors existed) always has it up to date.
function statePayload(state) {
  return {
    state: state.session.state,
    currentPhotoIndex: state.session.current_photo_index,
    photoUrl: state.currentPhoto ? state.currentPhoto.url : null,
    totalPhotos: state.totalPhotos,
    currentPhotoId: state.currentPhoto ? state.currentPhoto.id : null,
    currentPhotoAuthorId: state.session.state === 'revealed' && state.currentPhoto ? state.currentPhoto.author_id : undefined,
    currentPhotoAuthorName: revealedAuthorName(state),
    authors: state.authors.map(a => ({ id: a.id, name: a.name })),
    mode: state.mode,
    itemType: state.itemType,
    itemIndex: state.itemIndex,
    totalItems: state.totalItems,
    question: state.question,               // { id, text, options } without the answer
    questionReveal: state.questionReveal,   // { correctIndex, counts } only when revealed
    roundPoints: state.roundPoints,         // base points of the current round
    roundAwards: state.roundAwards,         // { playerId: points } only when revealed
    speedMode: state.speedMode,
    speedWindow: state.speedWindow,
    roundElapsedMs: state.session.state === 'playing' ? roundElapsed(state.session) : null, // phones: input lock
    pointsLimits: POINTS,
    pointsDefaults: pointsDefaults(state.session),
    theme: state.session.theme || 'none',
    musicUrl: musicUrl(state.session.theme || 'none'),
    scoresHidden: state.scoresHidden,     // final ranking under wraps (last reveal -> podium)
    podium: state.podium,                 // { step, total, revealed, done, ranking, pending } when finished
    streaks: state.streaks,               // { playerId: n } consecutive hits (n >= 2), revealed rounds only
    reactions: reactionsInfo(state.session),
    sfx: sfxInfo(state.session),
    tiebreak: !!state.session.speed_tiebreak, // speed tie-break setting
    ...autoInfo(state.session),
  };
}

// --- Helper: broadcast state ---
function broadcastState() {
  const state = getFullState();
  const online = [...connectedPlayers.keys()];
  io.emit('state_update', statePayload(state));
  io.emit('players_update', { players: state.players });
  io.emit('players_online', { online });
  if (state.question) {
    // No per-option counts before revealing (the TV must not show the distribution)
    io.emit('vote_count', {
      itemType: 'question',
      questionId: state.question.id,
      counts: {},
      totalVoters: state.totalVoters,
      totalPlayers: expectedVoters(stmts.getQVotes.all(state.question.id)),
    });
  }
  if (state.currentPhoto) {
    io.emit('vote_count', {
      itemType: 'photo',
      photoId: state.currentPhoto.id,
      counts: state.voteCounts,
      totalVoters: state.totalVoters,
      totalPlayers: expectedVoters(stmts.getVotesForPhoto.all(state.currentPhoto.id)),
    });
  }
}

// --- API Routes ---

// Public: admin login
app.post('/api/admin/login', rateLimitMiddleware('login', 5, 60000), (req, res) => {
  const { password } = req.body;
  if (!password || password !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Contraseña incorrecta' });
  }
  const token = generateAdminToken();
  res.json({ ok: true, token });
});

// Public: verify token
app.get('/api/admin/verify', (req, res) => {
  const token = req.headers['x-admin-token'];
  res.json({ valid: !!(token && adminTokens.has(token)) });
});

// Admin: show how the server sees the client IP (validates trust proxy / X-Forwarded-For)
app.get('/api/admin/whoami', requireAdmin, (req, res) => {
  res.json({
    ip: req.ip,
    ips: req.ips,
    xForwardedFor: req.headers['x-forwarded-for'] || null,
    xRealIp: req.headers['x-real-ip'] || null,
    socketRemote: req.socket.remoteAddress,
    trustProxy: TRUST_PROXY,
  });
});

// Public: get state (players/TV need this without auth)
app.get('/api/state', (req, res) => {
  const state = getFullState();
  const theme = state.session.theme || 'none';
  // Photo authors are the answers: only an authenticated admin sees them all. Everyone else gets
  // no author_id, except the current photo's once it has been revealed.
  const token = req.headers['x-admin-token'];
  if (!(token && adminTokens.has(token))) {
    state.photos = state.photos.map(({ author_id, ...p }) => p);
    if (state.currentPhoto && state.session.state !== 'revealed') {
      const { author_id, ...p } = state.currentPhoto;
      state.currentPhoto = p;
    }
  }
  res.json({ ...state, currentPhotoAuthorName: revealedAuthorName(state), maxUploadMB: MAX_UPLOAD_MB, pointsLimits: POINTS, pointsDefaults: pointsDefaults(state.session), speedWindowLimits: SPEED_WINDOW, theme, musicUrl: musicUrl(theme), roundElapsedMs: state.session.state === 'playing' ? roundElapsed(state.session) : null, reactions: reactionsInfo(state.session), sfx: sfxInfo(state.session), tiebreak: !!state.session.speed_tiebreak, ...autoInfo(state.session) });
});

// ---- All routes below require admin auth ----

// Upload photo
function uploadSingle(req, res, next) {
  upload.single('photo')(req, res, (err) => {
    if (!err) return next();
    // multer removes the partially written file itself when it aborts on a limit
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: `La foto supera el máximo de ${MAX_UPLOAD_MB} MB`, code: 'FILE_TOO_LARGE', maxUploadMB: MAX_UPLOAD_MB });
    }
    return res.status(400).json({ error: err.message || 'Subida no válida', code: err.code || 'INVALID_UPLOAD' });
  });
}

app.post('/api/upload', requireAdmin, uploadSingle, (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No se envió foto' });
  if (req.file.size === 0) {
    try { fs.unlinkSync(req.file.path); } catch {}
    return res.status(400).json({ error: 'El archivo está vacío (0 bytes)', code: 'EMPTY_FILE' });
  }
  const authorId = parseInt(req.body.author_id, 10);
  const author = Number.isInteger(authorId) ? db.prepare('SELECT id FROM authors WHERE id = ?').get(authorId) : null;
  if (!author) {
    try { fs.unlinkSync(req.file.path); } catch {}
    return res.status(400).json({ error: 'Autor no válido' });
  }
  const maxOrder = db.prepare('SELECT MAX(display_order) as m FROM photos').get();
  const order = (maxOrder.m || 0) + 1;
  const result = stmts.addPhoto.run(authorId, req.file.filename, order, pointsDefaults().photo);
  freezePhotoPoints(result.lastInsertRowid); // added mid-game: its value is fixed from now on
  broadcastState();
  res.json({ id: result.lastInsertRowid, filename: req.file.filename, url: `/photos/${req.file.filename}` });
});

// Freeze the points of photos that are not in the current game's snapshot yet
function freezePhotoPoints(photoId) {
  const session = stmts.getSession.get();
  if (session.state === 'lobby') return;
  let frozen = {};
  try { frozen = JSON.parse(session.photo_points || '{}') || {}; } catch {}
  const p = stmts.getPhotoById.get(photoId);
  if (!p || frozen[p.id] !== undefined) return;
  frozen[p.id] = p.points ?? POINTS.DEFAULT;
  db.prepare('UPDATE session SET photo_points = ? WHERE id = 1').run(JSON.stringify(frozen));
}

// Change a photo's points. A game in progress keeps the value it started with.
app.put('/api/photo/:id', requireAdmin, (req, res) => {
  const points = (req.body || {}).points;
  if (!isValidPoints(points)) return res.status(400).json({ error: POINTS_ERROR });
  const photo = stmts.getPhotoById.get(req.params.id);
  if (!photo) return res.status(404).json({ error: 'Foto no encontrada' });
  db.prepare('UPDATE photos SET points = ? WHERE id = ?').run(points, photo.id);
  broadcastState();
  res.json({ ok: true, id: photo.id, points });
});

// Delete photo
app.delete('/api/photo/:id', requireAdmin, (req, res) => {
  if (stmts.getSession.get().state !== 'lobby') return res.status(409).json({ error: 'No se puede borrar durante la partida. Resetea primero.' });
  const photo = stmts.getPhotoById.get(req.params.id);
  if (!photo) return res.status(404).json({ error: 'Foto no encontrada' });
  const filepath = path.join(__dirname, 'photos', photo.filename);
  stmts.deletePhoto.run(req.params.id);
  try { if (fs.existsSync(filepath)) fs.unlinkSync(filepath); } catch {}
  broadcastState();
  res.json({ ok: true });
});

// Create author
app.post('/api/authors', requireAdmin, (req, res) => {
  const name = sanitize(req.body.name, 50);
  if (!name) return res.status(400).json({ error: 'Falta nombre' });
  const result = stmts.addAuthor.run(name);
  broadcastState();
  res.json({ id: result.lastInsertRowid, name });
});

// Delete author (cascade deletes photos)
app.delete('/api/authors/:id', requireAdmin, (req, res) => {
  if (stmts.getSession.get().state !== 'lobby') return res.status(409).json({ error: 'No se puede borrar durante la partida. Resetea primero.' });
  const photos = stmts.getPhotosByAuthor.all(req.params.id);
  for (const photo of photos) {
    const filepath = path.join(__dirname, 'photos', photo.filename);
    try { if (fs.existsSync(filepath)) fs.unlinkSync(filepath); } catch {}
  }
  stmts.deleteAuthor.run(req.params.id);
  broadcastState();
  res.json({ ok: true });
});

// Start game
app.post('/api/game/start', requireAdmin, (req, res) => {
  const body = req.body || {};
  const mode = body.mode === undefined ? 'photos' : body.mode;
  if (!GAME_MODES.includes(mode)) return res.status(400).json({ error: `Modo no válido (${GAME_MODES.join(', ')})` });

  // Questions: explicit questionIds (in the given order) win over batchIds (all questions of the
  // batches, batch order as selected). Then optional shuffle and optional cut to questionCount.
  const hasIds = body.questionIds !== undefined, hasCount = body.questionCount !== undefined && body.questionCount !== null;
  if (mode === 'photos' && (hasIds || hasCount)) return res.status(400).json({ error: 'El modo solo fotos no usa preguntas' });
  if (hasCount && (!Number.isInteger(body.questionCount) || body.questionCount < 1)) return res.status(400).json({ error: 'El número de preguntas debe ser un entero mayor que 0' });
  if (body.shuffleQuestions !== undefined && typeof body.shuffleQuestions !== 'boolean') return res.status(400).json({ error: 'shuffleQuestions debe ser true o false' });
  if (body.speedMode !== undefined && typeof body.speedMode !== 'boolean') return res.status(400).json({ error: 'speedMode debe ser true o false' });
  const speedMode = body.speedMode === true;
  let speedWindow = SPEED_WINDOW.DEFAULT; // speedWindow without speedMode is ignored
  if (speedMode && body.speedWindow !== undefined) {
    if (!Number.isInteger(body.speedWindow) || body.speedWindow < SPEED_WINDOW.MIN || body.speedWindow > SPEED_WINDOW.MAX) {
      return res.status(400).json({ error: `La ventana del modo rápido debe ser un entero entre ${SPEED_WINDOW.MIN} y ${SPEED_WINDOW.MAX} s` });
    }
    speedWindow = body.speedWindow;
  }
  let questions = [];
  if (mode !== 'photos') {
    if (hasIds) {
      const ids = body.questionIds;
      if (!Array.isArray(ids) || !ids.every(Number.isInteger) || new Set(ids).size !== ids.length) {
        return res.status(400).json({ error: 'questionIds debe ser una lista de ids sin repetir' });
      }
      const missing = [];
      for (const id of ids) { const q = stmts.getQuestion.get(id); if (q) questions.push(q); else missing.push(id); }
      if (missing.length) return res.status(400).json({ error: `Preguntas inexistentes: ${missing.join(', ')}` });
    } else {
      const batchIds = Array.isArray(body.batchIds) ? [...new Set(body.batchIds.map(Number).filter(Number.isInteger))] : [];
      for (const id of batchIds) questions.push(...stmts.getQuestionsByBatch.all(id));
    }
    if (questions.length === 0) return res.status(400).json({ error: 'Selecciona al menos una pregunta' });
    // Default: shuffle when questions are picked one by one; the old batchIds-only call keeps its order
    if (body.shuffleQuestions === undefined ? hasIds : body.shuffleQuestions) {
      for (let i = questions.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [questions[i], questions[j]] = [questions[j], questions[i]];
      }
    }
    if (hasCount) questions = questions.slice(0, body.questionCount); // larger than the selection: all
    questions = questions.map(q => ({ type: 'question', id: q.id, text: q.text, options: JSON.parse(q.options), correctIndex: q.correct_index, points: q.points ?? POINTS.DEFAULT }));
  }

  const photos = mode === 'questions' ? [] : stmts.getPhotos.all();
  if (mode !== 'questions' && photos.length === 0) return res.status(400).json({ error: 'No hay fotos' });

  // Randomize photo order (Fisher-Yates)
  const shuffled = [...photos];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const updateOrder = db.transaction(() => {
    for (let i = 0; i < shuffled.length; i++) {
      stmts.randomizePhotos.run(i, shuffled[i].id);
    }
  });
  updateOrder();

  // Item sequence (photos mode keeps using the photo order directly)
  let sequence = [];
  if (mode === 'questions') sequence = questions;
  else if (mode === 'mixed') {
    const ps = shuffled.map(p => ({ type: 'photo', id: p.id }));
    for (let i = 0; i < Math.max(ps.length, questions.length); i++) {
      if (i < ps.length) sequence.push(ps[i]);
      if (i < questions.length) sequence.push(questions[i]);
    }
  }
  db.prepare('UPDATE session SET mode = ?, item_sequence = ? WHERE id = 1').run(mode, mode === 'photos' ? '' : JSON.stringify(sequence));
  const photoPoints = Object.fromEntries(shuffled.map(p => [p.id, p.points ?? POINTS.DEFAULT]));
  db.prepare('UPDATE session SET photo_points = ?, speed_mode = ?, speed_window = ? WHERE id = 1')
    .run(JSON.stringify(photoPoints), speedMode ? 1 : 0, speedWindow);

  // Reset scores and votes
  db.prepare('UPDATE players SET score = 0').run();
  stmts.deleteAllVotes.run();
  db.prepare('DELETE FROM question_votes').run();

  stmts.updatePhotoIndex.run(0);
  db.prepare('UPDATE session SET archived = 0, podium_step = 0, played_items = 0 WHERE id = 1').run();
  stmts.updateState.run('playing');
  markRoundStart();
  autoTick();
  broadcastState();
  res.json({ ok: true, mode, speedMode, speedWindow: speedMode ? speedWindow : undefined, totalPhotos: shuffled.length, totalQuestions: questions.length, totalItems: getItems().length });
});

// The server marks when a round starts (persisted); speed mode measures answers from here
function markRoundStart() { db.prepare('UPDATE session SET round_started_at = ? WHERE id = 1').run(Date.now()); }

// Reveal author
function doReveal() {
  const session = stmts.getSession.get();
  if (session.state !== 'playing') return { status: 400, error: 'No está en juego' };

  const item = getItems(session)[session.current_photo_index];
  if (!item) return { status: 400, error: 'No hay foto actual' };
  if (item.type === 'question') return doRevealQuestion(item, session);
  const currentPhoto = item.photo;

  const author = db.prepare('SELECT * FROM authors WHERE id = ?').get(currentPhoto.author_id);

  stmts.updateState.run('revealed');

  // Calculate points for correct votes
  const votes = stmts.getVotesForPhoto.all(currentPhoto.id);
  const awards = {};
  const updatePoints = db.transaction(() => {
    for (const vote of votes) {
      const correct = vote.voted_for_author_id === currentPhoto.author_id;
      const pts = awardedPoints(correct, item, session, vote.elapsed_ms);
      awards[vote.player_id] = pts;
      db.prepare('UPDATE votes SET is_correct = ?, points = ? WHERE id = ?').run(correct ? 1 : 0, pts, vote.id);
      if (pts) stmts.updatePlayerScore.run(pts, vote.player_id);
    }
  });
  updatePoints();

  const hidden = scoresHidden(stmts.getSession.get());
  const ranking = hidden ? null : rankedPlayers();

  // Send individual results to each voter
  for (const vote of votes) {
    const correct = vote.voted_for_author_id === currentPhoto.author_id;
    io.to(`player:${vote.player_id}`).emit('vote_result', {
      itemType: 'photo',
      photoId: currentPhoto.id,
      correct,
      points: awards[vote.player_id],
      authorName: author ? author.name : 'Desconocido',
    });
  }

  io.emit('revealed', {
    itemType: 'photo',
    authorId: currentPhoto.author_id,
    authorName: author ? author.name : 'Desconocido',
    ranking,
    scoresHidden: hidden,
    roundPoints: item.points,
    roundAwards: awards,
  });

  autoTick();
  broadcastState();
  return { ok: true, authorName: author ? author.name : 'Desconocido' };
}
// Reveal a question round: same flow and points rules as a photo
function doRevealQuestion(item, session) {
  const q = item.question;
  stmts.updateState.run('revealed');
  const votes = stmts.getQVotes.all(q.id);
  const awards = {};
  db.transaction(() => {
    for (const vote of votes) {
      const correct = vote.option_index === q.correctIndex;
      const pts = awardedPoints(correct, item, session, vote.elapsed_ms);
      awards[vote.player_id] = pts;
      db.prepare('UPDATE question_votes SET is_correct = ?, points = ? WHERE id = ?').run(correct ? 1 : 0, pts, vote.id);
      if (pts) stmts.updatePlayerScore.run(pts, vote.player_id);
    }
  })();
  const hidden = scoresHidden(stmts.getSession.get());
  const ranking = hidden ? null : rankedPlayers();
  const correctText = q.options[q.correctIndex];
  for (const vote of votes) {
    const correct = vote.option_index === q.correctIndex;
    io.to(`player:${vote.player_id}`).emit('vote_result', {
      itemType: 'question', questionId: q.id, correct, points: awards[vote.player_id],
      correctIndex: q.correctIndex, correctText,
    });
  }
  io.emit('revealed', {
    itemType: 'question', questionId: q.id, correctIndex: q.correctIndex, correctText,
    counts: questionCounts(q, votes), ranking, scoresHidden: hidden, roundPoints: item.points, roundAwards: awards,
  });
  autoTick();
  broadcastState();
  return { ok: true, correctIndex: q.correctIndex, correctText };
}
const sendResult = (res, r) => (r.ok ? res.json(r) : res.status(r.status).json({ error: r.error }));
app.post('/api/game/reveal', requireAdmin, (req, res) => sendResult(res, doReveal()));

// Next photo
function doNext() {
  const session = stmts.getSession.get();
  if (session.state !== 'revealed') return { status: 400, error: 'Revela la foto actual antes de pasar a la siguiente' };
  const items = getItems(session);
  const nextIndex = session.current_photo_index + 1;

  if (nextIndex >= items.length) {
    return { status: 400, error: 'No hay más rondas' };
  }

  stmts.updatePhotoIndex.run(nextIndex);
  stmts.updateState.run('playing');
  markRoundStart();
  autoTick();
  broadcastState();
  return { ok: true, photoIndex: nextIndex, itemIndex: nextIndex, totalItems: items.length };
}
app.post('/api/game/next', requireAdmin, (req, res) => sendResult(res, doNext()));

// Finish game
function doFinish() {
  const current = stmts.getSession.get();
  if (current.state === 'lobby') return { status: 400, error: 'No hay partida en curso' };
  if (current.state !== 'finished') {
    const played = current.state === 'revealed' ? current.current_photo_index + 1 : current.current_photo_index;
    db.prepare('UPDATE session SET state = ?, podium_step = 0, played_items = ? WHERE id = 1').run('finished', played);
  }
  // The game is archived when the 1st place is revealed (or now if there is no podium): the history
  // would otherwise show the final ranking before the podium does
  if (podiumTotal() === 0) archiveGame();
  autoTick(); // clears the round timers; in automatic mode, schedules the first podium step
  io.emit('game_finished', {}); // no ranking: the podium reveals it step by step
  broadcastState();
  return { ok: true };
}
app.post('/api/game/finish', requireAdmin, (req, res) => sendResult(res, doFinish()));

// Next podium step: announce (drumroll), then reveal one place after PODIUM_DRUMROLL_MS. After the 1st
// place, one more step shows the full ranking. A click during the drumroll is ignored (double click).
function doPodium() {
  const s = stmts.getSession.get();
  if (s.state !== 'finished') return { status: 400, error: 'La partida no ha terminado' };
  if (podiumPending) return { ok: true, pending: true };
  const total = podiumTotal();
  const cur = s.podium_step || 0;
  if (cur > total) return { status: 400, error: 'El podio ya está completo' };
  clearAutoTimer();
  if (cur === total) { // full ranking: no suspense needed
    db.prepare('UPDATE session SET podium_step = ? WHERE id = 1').run(total + 1);
    autoTick();
    broadcastState();
    return { ok: true, step: total + 1, ranking: true };
  }
  const step = cur + 1;
  const place = total - step + 1;
  io.emit('podium_drumroll', { step, total, place });
  podiumPending = setTimeout(() => {
    podiumPending = null;
    try {
      const now = stmts.getSession.get();
      if (now.state !== 'finished' || (now.podium_step || 0) !== cur) return; // reset/purged meanwhile
      db.prepare('UPDATE session SET podium_step = ? WHERE id = 1').run(step);
      const group = podiumGroups()[place - 1] || null;
      io.emit('podium_step', { step, total, place, group }); // only the place just revealed
      if (step >= total) {
        archiveGame();
        for (const pid of connectedPlayers.keys()) sendFinalResult(io.to(`player:${pid}`), pid);
      }
      autoTick();
      broadcastState();
    } catch (err) { console.error('[Podium]', err.message); }
  }, PODIUM_DRUMROLL_MS);
  broadcastState();
  return { ok: true, step, place };
}
app.post('/api/game/podium', requireAdmin, (req, res) => sendResult(res, doPodium()));

// A player's final result, once the 1st place is out (to their own sockets only)
function finalResult(playerId) {
  const s = stmts.getSession.get();
  if (s.state !== 'finished' || (s.podium_step || 0) < podiumTotal()) return null;
  const groups = podiumGroups();
  const g = groups.find(gr => gr.players.some(p => p.id === playerId));
  if (!g) return null;
  // Post-game summary (own data only): place, points, hits over the rounds played, best streak, split by type
  const stats = playerStats(s);
  const st = stats.byPlayer[playerId] || { correct: 0, maxStreak: 0, photoCorrect: 0, questionCorrect: 0 };
  return {
    place: g.place, score: g.score, podium: g.place <= podiumTotal(groups),
    correct: st.correct, rounds: stats.rounds, maxStreak: st.maxStreak,
    photoCorrect: st.photoCorrect, photoRounds: stats.photoRounds,
    questionCorrect: st.questionCorrect, questionRounds: stats.questionRounds,
  };
}
function sendFinalResult(target, playerId) {
  const r = finalResult(playerId);
  if (r) target.emit('final_result', r);
}

// Reset game
app.post('/api/game/reset', requireAdmin, (req, res) => {
  archiveGame();
  const resetAll = db.transaction(() => {
    stmts.resetSession.run('lobby');
    stmts.deleteAllVotes.run();
    db.prepare('DELETE FROM question_votes').run(); // question batches are kept
    db.prepare('UPDATE players SET score = 0').run();
  });
  resetAll();
  autoTick(); // lobby: clears any pending automatic timer
  broadcastState();
  res.json({ ok: true });
});

// Update game URL
app.post('/api/game/url', requireAdmin, (req, res) => {
  const url = sanitize(req.body.url, 500);
  if (url === undefined) return res.status(400).json({ error: 'Falta url' });
  stmts.updateGameUrl.run(url);
  broadcastState();
  res.json({ ok: true });
});

// --- Admin: Purge all data ---
app.post('/api/admin/purge', requireAdmin, (req, res) => {
  const includeHistory = req.body && req.body.includeHistory === true;
  purgeAllData(includeHistory);
  connectedPlayers.clear();
  autoTick();
  broadcastState();
  res.json({ ok: true });
});

// --- Admin: Get/Set auto-purge config ---
app.get('/api/admin/auto-purge', requireAdmin, (req, res) => {
  const session = db.prepare('SELECT auto_purge_days FROM session WHERE id = 1').get();
  res.json({ autoPurgeDays: session ? session.auto_purge_days : 0 });
});

// --- Admin: automatic advance (mode can be switched in the middle of a game) ---
app.post('/api/admin/auto', requireAdmin, (req, res) => {
  const b = req.body || {};
  const cur = stmts.getSession.get();
  let mode = cur.auto_mode, delay = cur.auto_delay_s, timeout = cur.auto_timeout_s;
  if (b.mode !== undefined) {
    if (b.mode !== 'manual' && b.mode !== 'auto') return res.status(400).json({ error: 'Modo no válido (manual, auto)' });
    mode = b.mode === 'auto' ? 1 : 0;
  }
  if (b.delay !== undefined) {
    if (!Number.isInteger(b.delay) || b.delay < AUTO_DELAY_RANGE[0] || b.delay > AUTO_DELAY_RANGE[1]) {
      return res.status(400).json({ error: `Delay entre ${AUTO_DELAY_RANGE[0]} y ${AUTO_DELAY_RANGE[1]} s` });
    }
    delay = b.delay;
  }
  if (b.timeout !== undefined) {
    if (!Number.isInteger(b.timeout) || b.timeout < AUTO_TIMEOUT_RANGE[0] || b.timeout > AUTO_TIMEOUT_RANGE[1]) {
      return res.status(400).json({ error: `Timeout entre ${AUTO_TIMEOUT_RANGE[0]} y ${AUTO_TIMEOUT_RANGE[1]} s` });
    }
    timeout = b.timeout;
  }
  db.prepare('UPDATE session SET auto_mode = ?, auto_delay_s = ?, auto_timeout_s = ? WHERE id = 1').run(mode, delay, timeout);
  // New delay/timeout apply to the next timer; a mode change acts now (cancel, or resume)
  if (mode !== cur.auto_mode) clearAutoTimer();
  autoTick();
  broadcastState();
  res.json({ ok: true, ...autoInfo(stmts.getSession.get()) });
});

// --- Admin: default points for new photos / questions ({ photo?, question? }, integers within POINTS)
app.post('/api/admin/points-defaults', requireAdmin, (req, res) => {
  const b = req.body || {};
  const cur = pointsDefaults();
  for (const k of ['photo', 'question']) {
    if (b[k] === undefined) continue;
    if (!isValidPoints(b[k])) return res.status(400).json({ error: POINTS_ERROR });
    cur[k] = b[k];
  }
  db.prepare('UPDATE session SET default_photo_points = ?, default_question_points = ? WHERE id = 1').run(cur.photo, cur.question);
  broadcastState();
  res.json({ ok: true, pointsDefaults: cur });
});

// "Aplicar a todas": set the default to every photo or every question. Lobby only (a game freezes its points
// anyway, but this keeps it obvious). { target: 'photos' | 'questions' } -> { changed }
app.post('/api/admin/points-apply', requireAdmin, (req, res) => {
  const target = (req.body || {}).target;
  if (target !== 'photos' && target !== 'questions') return res.status(400).json({ error: 'target debe ser photos o questions' });
  if (stmts.getSession.get().state !== 'lobby') return res.status(409).json({ error: 'Solo se puede aplicar sin partida en curso. Resetea primero.' });
  const d = pointsDefaults();
  const r = target === 'photos'
    ? db.prepare('UPDATE photos SET points = ? WHERE points IS NOT ?').run(d.photo, d.photo)
    : db.prepare('UPDATE questions SET points = ? WHERE points IS NOT ?').run(d.question, d.question); // changed = rows that differed
  broadcastState();
  res.json({ ok: true, target, points: target === 'photos' ? d.photo : d.question, changed: r.changes });
});

// --- Admin: fun settings, applied live ({ reactions?: boolean, sfx?: boolean, sfxVolume?: 0..100 })
// Speed tie-break on/off. Not while the results are on screen (finished): the podium / history would change.
app.post('/api/admin/tiebreak', requireAdmin, (req, res) => {
  const b = req.body || {};
  if (typeof b.enabled !== 'boolean') return res.status(400).json({ error: 'enabled debe ser true o false' });
  if (stmts.getSession.get().state === 'finished') return res.status(409).json({ error: 'No se puede cambiar con los resultados en pantalla; reinicia la partida antes' });
  db.prepare('UPDATE session SET speed_tiebreak = ? WHERE id = 1').run(b.enabled ? 1 : 0);
  broadcastState();
  res.json({ ok: true, tiebreak: b.enabled });
});

app.post('/api/admin/fx', requireAdmin, (req, res) => {
  const b = req.body || {};
  if (b.reactions !== undefined && typeof b.reactions !== 'boolean') return res.status(400).json({ error: 'reactions debe ser true o false' });
  if (b.sfx !== undefined && typeof b.sfx !== 'boolean') return res.status(400).json({ error: 'sfx debe ser true o false' });
  if (b.sfxVolume !== undefined && (!Number.isInteger(b.sfxVolume) || b.sfxVolume < 0 || b.sfxVolume > 100)) return res.status(400).json({ error: 'El volumen de efectos debe ser un entero entre 0 y 100' });
  if (b.reactions !== undefined) db.prepare('UPDATE session SET reactions_enabled = ? WHERE id = 1').run(b.reactions ? 1 : 0);
  if (b.sfx !== undefined) db.prepare('UPDATE session SET sfx_enabled = ? WHERE id = 1').run(b.sfx ? 1 : 0);
  if (b.sfxVolume !== undefined) db.prepare('UPDATE session SET sfx_volume = ? WHERE id = 1').run(b.sfxVolume);
  broadcastState();
  const s = stmts.getSession.get();
  res.json({ ok: true, reactions: !!s.reactions_enabled, sfx: sfxInfo(s) });
});

// --- Admin: visual theme (cosmetic; broadcast so TV/players update without reloading)
app.post('/api/admin/theme', requireAdmin, (req, res) => {
  const theme = req.body && req.body.theme;
  if (!THEMES.includes(theme)) return res.status(400).json({ error: `Temática no válida (${THEMES.join(', ')})` });
  db.prepare('UPDATE session SET theme = ? WHERE id = 1').run(theme);
  broadcastState();
  res.json({ ok: true, theme });
});

app.post('/api/admin/auto-purge', requireAdmin, (req, res) => {
  const { days } = req.body;
  const d = parseInt(days);
  if (isNaN(d) || d < 0 || d > 365) return res.status(400).json({ error: 'Valor inválido (0-365)' });
  db.prepare('UPDATE session SET auto_purge_days = ? WHERE id = 1').run(d);
  if (d > 0) {
    db.prepare('UPDATE session SET created_at = CURRENT_TIMESTAMP WHERE id = 1').run();
  }
  res.json({ ok: true, autoPurgeDays: d });
});

// --- Admin: Game history ---
app.get('/api/admin/history', requireAdmin, (req, res) => {
  const games = db.prepare('SELECT * FROM game_history ORDER BY finished_at DESC').all();
  const result = games.map(game => {
    const players = db.prepare(
      'SELECT * FROM game_history_players WHERE game_id = ? ORDER BY position ASC'
    ).all(game.id);
    return { ...game, players };
  });
  res.json({ games: result });
});

app.delete('/api/admin/history/:id', requireAdmin, (req, res) => {
  const { id } = req.params;
  db.prepare('DELETE FROM game_history_players WHERE game_id = ?').run(id);
  db.prepare('DELETE FROM game_history WHERE id = ?').run(id);
  res.json({ ok: true });
});

app.delete('/api/admin/history', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM game_history_players').run();
  db.prepare('DELETE FROM game_history').run();
  res.json({ ok: true });
});

// Catch-all: serve index.html for SPA routing (local/Docker-only mode)
// --- Admin: merge duplicate players (e.g. same person joined from two browsers) ---
// Votes of the merged players move to the target; when target and a merged player voted
// the same photo, the target's vote is kept (otherwise the first merged player's), and the
// points of the discarded vote are not added. Merged players disappear; their old ids
// become aliases of the target so their browsers reconnect as the target.
function mergePlayers(targetId, sourceIds) {
  const getPlayer = db.prepare('SELECT * FROM players WHERE id = ?');
  return db.transaction(() => {
    const target = getPlayer.get(targetId);
    if (!target) throw Object.assign(new Error('El jugador destino no existe'), { status: 400 });
    const sources = sourceIds.map(id => getPlayer.get(id));
    if (sources.some(p => !p)) throw Object.assign(new Error('Algún jugador a fusionar no existe'), { status: 400 });

    let score = target.score;
    let movedVotes = 0;
    let droppedVotes = 0;
    for (const src of sources) {
      score += src.score;
      for (const v of db.prepare('SELECT * FROM votes WHERE player_id = ?').all(src.id)) {
        if (stmts.hasVoted.get(targetId, v.photo_id)) {
          db.prepare('DELETE FROM votes WHERE id = ?').run(v.id);
          score -= v.points; // that photo already counts once for the target
          droppedVotes++;
        } else {
          db.prepare('UPDATE votes SET player_id = ? WHERE id = ?').run(targetId, v.id);
          movedVotes++;
        }
      }
      for (const v of db.prepare('SELECT * FROM question_votes WHERE player_id = ?').all(src.id)) {
        if (stmts.hasAnswered.get(targetId, v.question_id)) {
          db.prepare('DELETE FROM question_votes WHERE id = ?').run(v.id);
          score -= v.points;
          droppedVotes++;
        } else {
          db.prepare('UPDATE question_votes SET player_id = ? WHERE id = ?').run(targetId, v.id);
          movedVotes++;
        }
      }
      db.prepare('DELETE FROM players WHERE id = ?').run(src.id);
      db.prepare('UPDATE player_aliases SET target_id = ? WHERE target_id = ?').run(targetId, src.id);
      db.prepare('INSERT OR REPLACE INTO player_aliases (old_id, target_id) VALUES (?, ?)').run(src.id, targetId);
    }
    db.prepare('UPDATE players SET score = ? WHERE id = ?').run(Math.max(0, score), targetId);
    return { target: getPlayer.get(targetId), movedVotes, droppedVotes };
  })();
}

app.post('/api/admin/players/merge', requireAdmin, (req, res) => {
  const { targetId, sourceIds } = req.body || {};
  if (!isValidPlayerId(targetId) || !Array.isArray(sourceIds) || sourceIds.length === 0 || sourceIds.length > 50
      || !sourceIds.every(isValidPlayerId)) {
    return res.status(400).json({ error: 'Selecciona un jugador destino y al menos uno a fusionar' });
  }
  const unique = [...new Set(sourceIds)];
  if (unique.includes(targetId)) return res.status(400).json({ error: 'El destino no puede fusionarse consigo mismo' });

  let result;
  try { result = mergePlayers(targetId, unique); }
  catch (err) { return res.status(err.status || 500).json({ error: err.status ? err.message : 'Error al fusionar' }); }

  // Live sockets of merged players now act as the target (same room, same online entry)
  for (const srcId of unique) {
    const set = connectedPlayers.get(srcId);
    connectedPlayers.delete(srcId);
    for (const sid of set || []) {
      const s = io.sockets.sockets.get(sid);
      if (!s) continue;
      s.leave(`player:${srcId}`);
      s.playerId = targetId;
      s.join(`player:${targetId}`);
      if (!connectedPlayers.has(targetId)) connectedPlayers.set(targetId, new Set());
      connectedPlayers.get(targetId).add(sid);
      s.emit('joined', { playerId: targetId, name: result.target.name });
    }
  }
  // Everyone playing as the target re-learns whether they've voted the current photo
  for (const sid of connectedPlayers.get(targetId) || []) {
    const s = io.sockets.sockets.get(sid);
    if (s) sendVoteStatus(s, targetId);
  }
  autoTick(); // merged votes can complete "everyone voted"
  console.log(`[Merge] ${unique.length} player(s) merged into ${result.target.name}: ${result.movedVotes} votes moved, ${result.droppedVotes} duplicate(s) dropped`);
  broadcastState();
  const player = scoresHidden(stmts.getSession.get()) ? { id: result.target.id, name: result.target.name } : result.target;
  res.json({ ok: true, player, movedVotes: result.movedVotes, droppedVotes: result.droppedVotes });
});

// --- Admin: question batches (kept across games; reset and purge never delete them) ---
function questionOut(q) {
  return { id: q.id, batch_id: q.batch_id, text: q.text, options: JSON.parse(q.options), correctIndex: q.correct_index, points: q.points ?? POINTS.DEFAULT, display_order: q.display_order };
}
// Question = non-empty text + 2..4 non-empty options + exactly one correct option (index)
function parseQuestionBody(b) {
  b = b || {};
  const text = sanitize(b.text, 300);
  if (!text) return { error: 'Falta el texto de la pregunta' };
  if (!Array.isArray(b.options) || b.options.length < 2 || b.options.length > 4) return { error: 'La pregunta necesita entre 2 y 4 opciones' };
  const options = b.options.map(o => sanitize(o, 100));
  if (options.some(o => !o)) return { error: 'Ninguna opción puede estar vacía' };
  if (!Number.isInteger(b.correctIndex) || b.correctIndex < 0 || b.correctIndex >= options.length) return { error: 'Marca la opción correcta' };
  // points: optional (create: default, edit: keep the current value); if sent it must be valid
  if (b.points !== undefined && !isValidPoints(b.points)) return { error: POINTS_ERROR };
  return { text, options, correctIndex: b.correctIndex, points: b.points };
}

app.get('/api/admin/batches', requireAdmin, (req, res) => {
  const batches = stmts.getBatches.all().map(b => {
    const questions = stmts.getQuestionsByBatch.all(b.id).map(questionOut);
    return { ...b, questionCount: questions.length, questions };
  });
  res.json({ batches });
});

app.post('/api/admin/batches', requireAdmin, (req, res) => {
  const name = sanitize((req.body || {}).name, 80);
  if (!name) return res.status(400).json({ error: 'Falta el nombre del lote' });
  const r = db.prepare('INSERT INTO question_batches (name) VALUES (?)').run(name);
  res.json({ id: r.lastInsertRowid, name });
});

app.put('/api/admin/batches/:id', requireAdmin, (req, res) => {
  const name = sanitize((req.body || {}).name, 80);
  if (!name) return res.status(400).json({ error: 'Falta el nombre del lote' });
  if (!stmts.getBatch.get(req.params.id)) return res.status(404).json({ error: 'Lote no encontrado' });
  db.prepare('UPDATE question_batches SET name = ? WHERE id = ?').run(name, req.params.id);
  res.json({ ok: true, id: Number(req.params.id), name });
});

app.delete('/api/admin/batches/:id', requireAdmin, (req, res) => {
  if (!stmts.getBatch.get(req.params.id)) return res.status(404).json({ error: 'Lote no encontrado' });
  db.transaction(() => {
    db.prepare('DELETE FROM questions WHERE batch_id = ?').run(req.params.id);
    db.prepare('DELETE FROM question_batches WHERE id = ?').run(req.params.id);
  })();
  res.json({ ok: true });
});

app.get('/api/admin/batches/:id/questions', requireAdmin, (req, res) => {
  if (!stmts.getBatch.get(req.params.id)) return res.status(404).json({ error: 'Lote no encontrado' });
  res.json({ questions: stmts.getQuestionsByBatch.all(req.params.id).map(questionOut) });
});

app.post('/api/admin/batches/:id/questions', requireAdmin, (req, res) => {
  if (!stmts.getBatch.get(req.params.id)) return res.status(404).json({ error: 'Lote no encontrado' });
  const q = parseQuestionBody(req.body);
  if (q.error) return res.status(400).json({ error: q.error });
  const max = db.prepare('SELECT MAX(display_order) as m FROM questions WHERE batch_id = ?').get(req.params.id).m;
  const r = db.prepare('INSERT INTO questions (batch_id, text, options, correct_index, display_order, points) VALUES (?, ?, ?, ?, ?, ?)')
    .run(req.params.id, q.text, JSON.stringify(q.options), q.correctIndex, (max || 0) + 1, q.points ?? pointsDefaults().question);
  res.json(questionOut(stmts.getQuestion.get(r.lastInsertRowid)));
});

// Editing/deleting a question never affects a game in progress (the game uses a snapshot)
app.put('/api/admin/questions/:id', requireAdmin, (req, res) => {
  const current = stmts.getQuestion.get(req.params.id);
  if (!current) return res.status(404).json({ error: 'Pregunta no encontrada' });
  const q = parseQuestionBody(req.body);
  if (q.error) return res.status(400).json({ error: q.error });
  db.prepare('UPDATE questions SET text = ?, options = ?, correct_index = ?, points = ? WHERE id = ?')
    .run(q.text, JSON.stringify(q.options), q.correctIndex, q.points ?? current.points ?? POINTS.DEFAULT, req.params.id);
  res.json(questionOut(stmts.getQuestion.get(req.params.id)));
});

app.delete('/api/admin/questions/:id', requireAdmin, (req, res) => {
  if (!stmts.getQuestion.get(req.params.id)) return res.status(404).json({ error: 'Pregunta no encontrada' });
  db.prepare('DELETE FROM questions WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// --- Shareable gallery (admin creates/revokes; anyone with the link can look) ---
const galleryOut = (r) => ({ token: r.token, createdAt: r.created_at, expiresAt: r.expires_at });
const activeGalleries = () => db.prepare('SELECT * FROM gallery_links WHERE revoked = 0 AND expires_at > ? ORDER BY created_at DESC').all(Date.now());

app.get('/api/admin/gallery', requireAdmin, (req, res) => res.json({ links: activeGalleries().map(galleryOut) }));

app.post('/api/admin/gallery', requireAdmin, (req, res) => {
  const session = stmts.getSession.get();
  if (session.state !== 'finished') return res.status(409).json({ error: 'La galería se crea al terminar la partida' });
  const groups = podiumGroups();
  if ((session.podium_step || 0) < podiumTotal(groups)) return res.status(409).json({ error: 'Revela el podio antes de crear la galería' });
  const authors = new Map(stmts.getAuthors.all().map(a => [a.id, a.name]));
  const photos = revealedRounds(session, getItems(session)).filter(it => it.type === 'photo')
    .map(it => ({ id: it.photo.id, filename: it.photo.filename, author: authors.get(it.photo.author_id) || 'Desconocido', points: it.points }));
  if (!photos.length) return res.status(409).json({ error: 'Esta partida no tiene fotos' });
  const podium = groups.slice(0, podiumTotal(groups)).map(g => ({ place: g.place, score: g.score, tiebreak: !!g.tiebreak, names: g.players.map(p => p.name) }));
  db.prepare('DELETE FROM gallery_links WHERE expires_at <= ?').run(Date.now()); // housekeeping
  const token = crypto.randomBytes(24).toString('base64url'); // 192 random bits
  const now = Date.now();
  db.prepare('INSERT INTO gallery_links (token, created_at, expires_at, snapshot) VALUES (?, ?, ?, ?)')
    .run(token, now, now + GALLERY_TTL_MS, JSON.stringify({ photos, podium }));
  res.json({ ok: true, ...galleryOut({ token, created_at: now, expires_at: now + GALLERY_TTL_MS }) });
});

app.delete('/api/admin/gallery/:token', requireAdmin, (req, res) => {
  const r = db.prepare('UPDATE gallery_links SET revoked = 1 WHERE token = ? AND revoked = 0').run(String(req.params.token));
  if (!r.changes) return res.status(404).json({ error: 'Enlace no encontrado' });
  res.json({ ok: true });
});

const escHtml = (v) => String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function galleryPage(title, body) {
  return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer"><title>${escHtml(title)}</title>
<style>
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0f0d1a; color: #f4f2ff; }
  main { max-width: 1100px; margin: 0 auto; padding: 28px 18px 60px; }
  h1 { text-align: center; font-size: 2.2rem; margin: 0 0 6px; }
  .sub { text-align: center; color: #a9a3c7; margin: 0 0 28px; }
  .podium { display: flex; justify-content: center; align-items: flex-end; gap: 12px; margin: 0 auto 40px; max-width: 640px; }
  .step { flex: 1; text-align: center; }
  .step .names { font-weight: 700; font-size: 1.05rem; word-break: break-word; }
  .step .pts { color: #f7c948; font-weight: 700; margin-bottom: 6px; }
  .step .tb { color: #9ca3af; font-size: .75rem; margin: -4px 0 6px; }
  .block { border-radius: 14px 14px 0 0; font-size: 2rem; padding-top: 10px; }
  .p1 .block { height: 150px; background: linear-gradient(#f7c948, #c9952b); }
  .p2 .block { height: 110px; background: linear-gradient(#d9dee5, #9aa4b1); }
  .p3 .block { height: 80px; background: linear-gradient(#e0a06a, #a8652e); }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 16px; }
  figure { margin: 0; background: #1c1930; border-radius: 14px; overflow: hidden; }
  figure img { width: 100%; height: 230px; object-fit: cover; display: block; background: #000; }
  figcaption { padding: 10px 12px; display: flex; justify-content: space-between; gap: 8px; }
  figcaption b { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  figcaption span { color: #f7c948; white-space: nowrap; }
  .na { text-align: center; padding: 120px 20px; font-size: 1.5rem; color: #a9a3c7; }
</style></head><body><main>${body}</main></body></html>`;
}
// Same answer for an unknown, revoked or expired token and for a gallery whose photos are gone (no hints)
function galleryUnavailable(res) {
  res.status(404).send(galleryPage('Galería no disponible', '<p class="na">Galería no disponible</p>'));
}
app.get('/galeria/:token', rateLimitMiddleware('gallery', 60, 60000), (req, res) => {
  res.set({ 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  const token = String(req.params.token);
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return galleryUnavailable(res);
  const row = db.prepare('SELECT * FROM gallery_links WHERE token = ?').get(token);
  if (!row || row.revoked || row.expires_at <= Date.now()) return galleryUnavailable(res);
  let snap;
  try { snap = JSON.parse(row.snapshot); } catch { return galleryUnavailable(res); }
  const photosDir = path.join(__dirname, 'photos');
  const photos = (snap.photos || []).filter(p => {
    const live = stmts.getPhotoById.get(p.id);
    return live && live.filename === p.filename && fs.existsSync(path.join(photosDir, path.basename(p.filename)));
  });
  if (!photos.length) return galleryUnavailable(res);
  const medal = ['', '🥇', '🥈', '🥉'];
  const podium = [2, 1, 3].map(place => (snap.podium || []).find(g => g.place === place)).filter(Boolean)
    .map(g => `<div class="step p${g.place}"><div class="names">${g.names.map(escHtml).join('<br>')}</div><div class="pts">${g.score} pts</div>${g.tiebreak ? '<div class="tb">desempate por rapidez</div>' : ''}<div class="block">${medal[g.place]}</div></div>`).join('');
  const grid = photos.map(p => `<figure><img src="/photos/${encodeURIComponent(path.basename(p.filename))}" alt="Foto de ${escHtml(p.author)}" loading="lazy">
<figcaption><b>📸 ${escHtml(p.author)}</b><span>${p.points} ${p.points === 1 ? 'punto' : 'puntos'}</span></figcaption></figure>`).join('');
  res.send(galleryPage('Galería · Photo Quiz', `<h1>📷 Photo Quiz</h1><p class="sub">Las fotos de la partida y quién hizo cada una</p>
<section class="podium">${podium}</section><section class="grid">${grid}</section>`));
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// --- Socket.io ---
function removeConnection(socket) {
  const set = connectedPlayers.get(socket.playerId);
  if (!set) return;
  set.delete(socket.id);
  if (set.size === 0) connectedPlayers.delete(socket.playerId);
}

function isValidPlayerId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 64;
}
// Wrap socket handlers: a malformed message must never crash the whole server
function safeHandler(name, fn) {
  return (...args) => {
    try { fn(...args); } catch (err) { console.error(`[Socket:${name}]`, err.message); }
  };
}

// --- Automatic advance engine (server-side, so TV/admin/players stay consistent) ---
// One pending timer at most, tagged with the phase and photo it belongs to:
//   playing  -> 'reveal:<photoId>' safety timeout (reveal even if votes are missing)
//   revealed -> 'next:<photoId>'   delay, then next photo (or finish after the last one)
// autoTick() is called after anything that can change the outcome (votes, joins, disconnects,
// manual actions, mode changes). Timers re-validate the state when they fire, so a stale timer
// can never act on a photo/game it wasn't created for (no double advance).
let autoTimer = null; // { key, handle, deadline }
function clearAutoTimer() {
  if (autoTimer) clearTimeout(autoTimer.handle);
  autoTimer = null;
}
function setAutoTimer(key, ms, fn) {
  if (autoTimer && autoTimer.key === key) return; // already scheduled for this photo/phase
  clearAutoTimer();
  const t = { key, deadline: Date.now() + ms };
  t.handle = setTimeout(() => {
    if (autoTimer !== t) return;
    autoTimer = null;
    try { fn(); } catch (err) { console.error('[Auto]', err.message); }
  }, ms);
  autoTimer = t;
}
function autoInfo(session) {
  return {
    autoMode: session.auto_mode ? 'auto' : 'manual',
    autoDelay: session.auto_delay_s,
    autoTimeout: session.auto_timeout_s,
    // What the automatic mode will do next and in how many ms (for countdowns in the UI)
    autoPending: autoTimer ? { action: autoTimer.key.split(':')[0], inMs: Math.max(0, autoTimer.deadline - Date.now()) } : null,
  };
}
function autoTick() {
  const session = stmts.getSession.get();
  if (session.auto_mode && session.state === 'finished') {
    // Podium: one place every auto_delay_s, from the 3rd to the 1st (the full ranking stays manual)
    const step = session.podium_step || 0;
    if (podiumPending || step >= podiumTotal()) { clearAutoTimer(); return; }
    setAutoTimer(`podium:${step}`, session.auto_delay_s * 1000, () => {
      const s = stmts.getSession.get();
      if (!s.auto_mode || s.state !== 'finished' || (s.podium_step || 0) !== step) return autoTick();
      doPodium();
    });
    return;
  }
  if (!session.auto_mode || (session.state !== 'playing' && session.state !== 'revealed')) { clearAutoTimer(); return; }
  const items = getItems(session);
  const photo = items[session.current_photo_index]; // current item (photo or question)
  if (!photo) { clearAutoTimer(); return; }
  const key = itemKey(photo);
  const sameItem = (s) => itemKey(getItems(s)[s.current_photo_index]) === key;

  if (session.state === 'playing') {
    // "Everyone" = players connected right now (same notion as the TV vote counter). With nobody
    // connected (server restart, total wifi drop) we don't guess: the safety timeout covers it.
    const votes = photo.type === 'question' ? stmts.getQVotes.all(photo.id) : stmts.getVotesForPhoto.all(photo.id);
    const voters = new Set(votes.map(v => v.player_id));
    const online = [...connectedPlayers.keys()];
    if (online.length > 0 && online.every(id => voters.has(id))) {
      clearAutoTimer();
      console.log(`[Auto] all ${online.length} connected player(s) voted photo ${session.current_photo_index + 1}: reveal`);
      doReveal();
      return;
    }
    setAutoTimer(`reveal:${key}`, session.auto_timeout_s * 1000, () => {
      const s = stmts.getSession.get();
      if (!s.auto_mode || s.state !== 'playing' || !sameItem(s)) return autoTick();
      console.log(`[Auto] safety timeout (${s.auto_timeout_s}s) on photo ${s.current_photo_index + 1}: reveal`);
      doReveal();
    });
  } else {
    setAutoTimer(`next:${key}`, session.auto_delay_s * 1000, () => {
      const s = stmts.getSession.get();
      const all = getItems(s);
      if (!s.auto_mode || s.state !== 'revealed' || !sameItem(s)) return autoTick();
      if (s.current_photo_index + 1 >= all.length) { console.log('[Auto] last photo: finish'); doFinish(); }
      else doNext();
    });
  }
}
// A disconnect can complete "everyone voted"; wait briefly so a page reload isn't counted as leaving
function autoTickSoon() { setTimeout(() => { try { autoTick(); broadcastState(); } catch (e) { console.error('[Auto]', e.message); } }, 1500); }

// Tell a player's socket if it already voted for the current photo, and the result if revealed
function sendVoteStatus(socket, playerId) {
  const session = stmts.getSession.get();
  const item = getItems(session)[session.current_photo_index];
  if (!item) return;
  if (item.type === 'question') {
    const q = item.question;
    const ans = db.prepare('SELECT * FROM question_votes WHERE player_id = ? AND question_id = ?').get(playerId, q.id);
    let result = null;
    if (ans && session.state === 'revealed') {
      const correct = ans.option_index === q.correctIndex;
      result = { itemType: 'question', questionId: q.id, correct, points: ans.points, correctIndex: q.correctIndex, correctText: q.options[q.correctIndex] };
    }
    socket.emit('vote_status', { itemType: 'question', itemKey: itemKey(item), questionId: q.id, hasVoted: !!ans, result });
    return;
  }
  const currentPhoto = item.photo;
  const existingVote = db.prepare('SELECT * FROM votes WHERE player_id = ? AND photo_id = ?').get(playerId, currentPhoto.id);
  let result = null;
  if (existingVote && session.state === 'revealed') {
    const author = db.prepare('SELECT name FROM authors WHERE id = ?').get(currentPhoto.author_id);
    const correct = existingVote.voted_for_author_id === currentPhoto.author_id;
    result = { itemType: 'photo', photoId: currentPhoto.id, correct, points: existingVote.points, authorName: author ? author.name : 'Desconocido' };
  }
  socket.emit('vote_status', { itemType: 'photo', itemKey: itemKey(item), photoId: currentPhoto.id, hasVoted: !!existingVote, result });
}

const connectedPlayers = new Map(); // playerId -> Set<socketId> (a player may have several tabs)
const reactionLast = new Map();      // playerId -> ms of the last reaction accepted
let reactionWindow = { start: 0, count: 0 }; // global reactions accepted in the current second

io.on('connection', (socket) => {
  console.log(`Socket conectado: ${socket.id}`);

  // Send current state on connect
  const state = getFullState();
  socket.emit('state_update', statePayload(state));
  socket.emit('players_update', { players: state.players });

  socket.on('join', safeHandler('join', (payload) => {
    const { playerId, name } = payload || {};
    if (!isValidPlayerId(playerId) || typeof name !== 'string') return;
    const safeName = sanitize(name, 30);
    if (!safeName) { socket.emit('join_error', { error: 'Nombre no válido' }); return; }

    // Identity: a playerId that exists in the current game reconnects to that player (name,
    // votes and points kept). An id that was merged into another player reconnects as that
    // player. Any other id (unknown, or wiped by a purge) simply starts a new player.
    let finalId = playerId;
    let finalName = safeName;
    const alias = db.prepare('SELECT target_id FROM player_aliases WHERE old_id = ?').get(playerId);
    const aliasTarget = alias && db.prepare('SELECT * FROM players WHERE id = ?').get(alias.target_id);
    if (aliasTarget) { finalId = aliasTarget.id; finalName = aliasTarget.name; }

    if (socket.playerId && socket.playerId !== finalId) {
      removeConnection(socket);
      socket.leave(`player:${socket.playerId}`);
    }
    socket.playerId = finalId;
    socket.join(`player:${finalId}`);
    if (!connectedPlayers.has(finalId)) connectedPlayers.set(finalId, new Set());
    connectedPlayers.get(finalId).add(socket.id);
    if (aliasTarget) stmts.updatePlayerSeen.run(finalId);
    else stmts.upsertPlayer.run(finalId, finalName);
    socket.emit('joined', { playerId: finalId, name: finalName });

    sendVoteStatus(socket, finalId);
    sendFinalResult(socket, finalId);
    autoTick();
    broadcastState();
  }));

  socket.on('vote', safeHandler('vote', (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const { playerId, authorId, photoId } = payload || {};
    if (!isValidPlayerId(playerId) || !Number.isInteger(authorId)) return reply({ ok: false, reason: 'invalid' });
    // Socket must have joined, and can only vote with its own playerId
    if (!socket.playerId || socket.playerId !== playerId) return reply({ ok: false, reason: 'not_joined' });

    const session = stmts.getSession.get();
    if (session.state !== 'playing') return reply({ ok: false, reason: 'closed' });

    const item = getItems(session)[session.current_photo_index];
    const currentPhoto = item && item.type === 'photo' ? item.photo : null;
    if (!currentPhoto) return reply({ ok: false, reason: 'closed' });
    // Vote was meant for a previous photo (e.g. retried after reconnect): reject, don't misassign
    if (photoId !== undefined && photoId !== currentPhoto.id) return reply({ ok: false, reason: 'closed' });
    if (!db.prepare('SELECT id FROM authors WHERE id = ?').get(authorId)) return reply({ ok: false, reason: 'invalid' });

    // Already voted: idempotent success (safe for client retries)
    const existing = stmts.hasVoted.get(playerId, currentPhoto.id);
    if (existing) return reply({ ok: true, photoId: currentPhoto.id, duplicate: true });

    const isCorrect = currentPhoto.author_id === authorId ? 1 : 0;
    stmts.addVote.run(playerId, currentPhoto.id, authorId, isCorrect, roundElapsed(session)); // points on reveal
    reply({ ok: true, photoId: currentPhoto.id });

    // Broadcast updated vote counts
    const votes = stmts.getVotesForPhoto.all(currentPhoto.id);
    const counts = {};
    for (const v of votes) {
      counts[v.voted_for_author_id] = (counts[v.voted_for_author_id] || 0) + 1;
    }
    io.emit('vote_count', {
      itemType: 'photo',
      photoId: currentPhoto.id,
      counts,
      totalVoters: votes.length,
      totalPlayers: expectedVoters(votes),
    });
    if (session.auto_mode) autoTick();
  }));

  // Answer to a question round: same rules as a photo vote (joined, own id, once, only while playing)
  socket.on('answer', safeHandler('answer', (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const { playerId, optionIndex, questionId } = payload || {};
    if (!isValidPlayerId(playerId) || !Number.isInteger(optionIndex)) return reply({ ok: false, reason: 'invalid' });
    if (!socket.playerId || socket.playerId !== playerId) return reply({ ok: false, reason: 'not_joined' });

    const session = stmts.getSession.get();
    if (session.state !== 'playing') return reply({ ok: false, reason: 'closed' });
    const item = getItems(session)[session.current_photo_index];
    if (!item || item.type !== 'question') return reply({ ok: false, reason: 'closed' });
    const q = item.question;
    if (questionId !== undefined && questionId !== q.id) return reply({ ok: false, reason: 'closed' });
    if (optionIndex < 0 || optionIndex >= q.options.length) return reply({ ok: false, reason: 'invalid' });

    if (stmts.hasAnswered.get(playerId, q.id)) return reply({ ok: true, questionId: q.id, duplicate: true });
    stmts.addQVote.run(playerId, q.id, optionIndex, optionIndex === q.correctIndex ? 1 : 0, roundElapsed(session)); // points on reveal
    reply({ ok: true, questionId: q.id });

    const votes = stmts.getQVotes.all(q.id);
    io.emit('vote_count', { itemType: 'question', questionId: q.id, counts: {}, totalVoters: votes.length, totalPlayers: expectedVoters(votes) });
    if (session.auto_mode) autoTick();
  }));

  // The TV joins its own room: reactions only go there
  socket.on('tv_join', safeHandler('tv_join', () => socket.join('tv')));

  // Emoji reaction: joined players only, from the fixed list, in the allowed phases, within the rate limits.
  // Anything else is dropped silently. The name is sent as plain text (the TV renders it with x-text).
  socket.on('reaction', safeHandler('reaction', (payload) => {
    if (!socket.playerId) return;
    const emoji = payload && payload.emoji;
    if (typeof emoji !== 'string') return;
    const session = stmts.getSession.get();
    if (!reactionList(session).includes(emoji)) return;
    if (!session.reactions_enabled || !reactionsOpen(session)) return;
    const now = Date.now();
    if (now - (reactionLast.get(socket.playerId) || 0) < REACTION_PLAYER_MS) return;
    if (now - reactionWindow.start >= 1000) reactionWindow = { start: now, count: 0 };
    if (reactionWindow.count >= REACTION_GLOBAL_PER_S) return;
    const player = db.prepare('SELECT name FROM players WHERE id = ?').get(socket.playerId);
    if (!player) return;
    reactionLast.set(socket.playerId, now);
    reactionWindow.count++;
    io.to('tv').emit('reaction', { emoji, name: player.name });
  }));

  socket.on('disconnect', () => {
    console.log(`Socket desconectado: ${socket.id}`);
    if (socket.playerId) {
      removeConnection(socket);
      io.emit('players_online', { online: [...connectedPlayers.keys()] });
      if (stmts.getSession.get().auto_mode) autoTickSoon();
    }
  });
});

// Periodic broadcast of online players
setInterval(() => {
  io.emit('players_online', { online: [...connectedPlayers.keys()] });
}, 5000);

// --- Error handler (no stack traces in production) ---
app.use((err, req, res, _next) => {
  console.error('[Error]', err.message);
  res.status(500).json({ error: process.env.NODE_ENV === 'production' ? 'Error interno' : err.message });
});

process.on('uncaughtException', (err) => console.error('[uncaughtException]', err));
process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));

// --- Start ---
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Photo Quiz server running on port ${PORT}`);
  autoTick(); // resume automatic mode after a restart (arms the safety timeout)
  console.log(`Admin password: ${ADMIN_PASSWORD === 'photoquiz' ? 'DEFAULT (photoquiz) — change ADMIN_PASSWORD env var!' : 'custom (set via env)'}`);
});
