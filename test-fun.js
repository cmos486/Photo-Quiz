#!/usr/bin/env node
/**
 * Podio, racha, reacciones y galería, por sockets y API (sin navegador).
 * Uso (SOLO local, servidor VACÍO y BD aislada; crea y BORRA datos: hace "Borrar datos" al final):
 *   ADMIN_PASSWORD=xxx DB=/ruta/a/data/quiz.db node test-fun.js http://localhost:3001
 *
 *  Podio   ningún cliente (sockets de jugador y de TV) ni /api/state recibe puntuaciones ni puestos antes de
 *          su paso: última revelación, fin de partida, redoble y cada paso; empates en el mismo escalón;
 *          menos de 3 jugadores; TV y móvil que se reconectan a mitad del podio; doble clic; final_result
 *          solo tras el 1º; archivado en el historial solo tras el 1º; galería 409 antes del podio.
 *  Racha   aciertos, fallos y no respuestas en rondas de foto y de pregunta; no cambia antes de revelar;
 *          fusión de jugadores (recalculada desde las respuestas movidas); resumen post-partida.
 *  Reacc.  rechazadas al votar, con emoji fuera de lista, por encima de 1 cada 1,5 s, por encima del tope
 *          global y desactivadas; aceptadas al revelar y en el podio, solo hacia la TV, nombre como texto.
 *  Galería token válido, revocado, caducado (se cambia expires_at en la BD), inventado y mal formado: mismo
 *          404 «Galería no disponible»; noindex; sin preguntas; tras «Borrar datos» (sin fotos) también 404.
 */
const { io } = require('socket.io-client');
const Database = require('better-sqlite3');

const BASE = (process.argv[2] || 'http://localhost:3001').replace(/\/$/, '');
const PASS = process.env.ADMIN_PASSWORD;
const DB_FILE = process.env.DB;
const UA = 'Mozilla/5.0 PhotoQuizFunTest/1.0';
const failures = [];
const check = (c, m, extra) => { console.log(`  ${c ? '✓' : '✗'} ${m}${!c && extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''}`); if (!c) failures.push(m); return c; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const DRUM = 1700; // podium drumroll (1.5 s) + margin
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

let token = '';
async function api(method, url, body) {
  const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', 'X-Admin-Token': token, 'User-Agent': UA }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const pub = async () => (await (await fetch(BASE + '/api/state', { headers: { 'User-Agent': UA } })).json());
const adminState = async () => (await api('GET', '/api/state')).data;

// A socket client that records every event it receives
function client(kind, name) {
  const s = io(BASE, { transports: ['websocket'], extraHeaders: { 'User-Agent': UA }, forceNew: true });
  const c = { s, name, id: name ? `fun-${name}` : null, events: [], last: {} };
  s.onAny((ev, data) => { c.events.push({ ev, data, t: Date.now() }); c.last[ev] = data; });
  c.ready = new Promise(r => s.on('connect', r)).then(() => {
    if (kind === 'tv') s.emit('tv_join');
    if (name) s.emit('join', { playerId: c.id, name });
  });
  return c;
}
const ack = (c, ev, payload) => new Promise(r => c.s.timeout(3000).emit(ev, { playerId: c.id, ...payload }, (e, res) => r(e ? { ok: false } : res)));

// Answers the current round: 'right', 'wrong' or null (no answer)
let qCorrect = {};
async function answer(c, how) {
  if (!how) return;
  const st = await adminState();
  if (st.itemType === 'question') {
    const ci = qCorrect[st.question.id];
    return ack(c, 'answer', { optionIndex: how === 'right' ? ci : (ci + 1) % st.question.options.length, questionId: st.question.id });
  }
  const right = st.currentPhoto.author_id;
  const wrong = st.authors.find(a => a.id !== right).id;
  return ack(c, 'vote', { authorId: how === 'right' ? right : wrong, photoId: st.currentPhoto.id });
}
// Does any event received by these clients (since index `from`) carry a score or a podium place?
function leaks(clients, fromIdx, allowedPlaces = []) {
  const out = [];
  for (const c of clients) {
    for (const e of c.events.slice(fromIdx.get(c) || 0)) {
      const d = e.data || {};
      if (e.ev === 'players_update' && d.players.some(p => p.score !== undefined)) out.push(`${c.name || 'tv'}: players_update con score`);
      if (e.ev === 'revealed' && d.ranking) out.push(`${c.name || 'tv'}: revealed con ranking`);
      if (e.ev === 'game_finished' && d.ranking) out.push(`${c.name || 'tv'}: game_finished con ranking`);
      if (e.ev === 'podium_drumroll' && (d.group || d.players)) out.push(`${c.name || 'tv'}: redoble con jugadores`);
      if (e.ev === 'podium_step' && !allowedPlaces.includes(d.place)) out.push(`${c.name || 'tv'}: podium_step del puesto ${d.place}`);
      if (e.ev === 'state_update' && d.podium && d.podium.revealed.some(g => !allowedPlaces.includes(g.place))) out.push(`${c.name || 'tv'}: state_update con puestos sin revelar`);
      if (e.ev === 'final_result') out.push(`${c.name || 'tv'}: final_result antes del 1º`);
    }
  }
  return out;
}
const mark = (clients) => new Map(clients.map(c => [c, c.events.length]));
async function pubLeak(allowedPlaces) {
  const st = await pub();
  const ast = await adminState();
  const bad = [];
  if (st.players.some(p => p.score !== undefined)) bad.push('/api/state público con score');
  if (ast.players.some(p => p.score !== undefined)) bad.push('/api/state de admin con score');
  if (st.podium && st.podium.revealed.some(g => !allowedPlaces.includes(g.place))) bad.push('/api/state con puestos sin revelar');
  return bad;
}

async function upload(authorId) {
  const fd = new FormData();
  fd.append('photo', new Blob([PNG], { type: 'image/png' }), 'p.png');
  fd.append('author_id', String(authorId));
  const res = await fetch(BASE + '/api/upload', { method: 'POST', headers: { 'X-Admin-Token': token, 'User-Agent': UA }, body: fd });
  return (await res.json()).id;
}
// Plays the whole game: plan[r][i] = 'right' | 'wrong' | null for player i in round r
async function play(players, plan, opts = {}) {
  const st0 = await adminState();
  for (let r = 0; r < st0.totalItems; r++) {
    for (let i = 0; i < players.length; i++) await answer(players[i], plan[r] && plan[r][i]);
    await sleep(150);
    if (opts.beforeReveal) await opts.beforeReveal(r);
    await api('POST', '/api/game/reveal');
    await sleep(250);
    if (opts.afterReveal) await opts.afterReveal(r);
    if (r < st0.totalItems - 1) { await api('POST', '/api/game/next'); await sleep(150); }
  }
}

(async () => {
  if (!PASS || !DB_FILE) { console.error('Faltan ADMIN_PASSWORD y DB'); process.exit(2); }
  token = (await api('POST', '/api/admin/login', { password: PASS })).data.token;
  // Ties by points share a step here: speed tie-break off (test-tiebreak.js covers it); restored at the end
  const tiebreak0 = (await api('GET', '/api/state')).data.tiebreak !== false;
  await api('POST', '/api/admin/tiebreak', { enabled: false });
  if (!token) throw new Error('login');
  const st0 = await adminState();
  if (st0.authors.length || st0.photos.length || st0.players.length || st0.session.state !== 'lobby') {
    console.error('ABORTADO: el servidor debe estar vacío (prueba solo para local)'); process.exit(3);
  }
  const db = new Database(DB_FILE);

  // Setup: 3 authors with 1 photo each, a TEST- batch with 3 questions
  const authorIds = [];
  for (const n of ['Ana', 'Bruno', 'Carla']) authorIds.push((await api('POST', '/api/authors', { name: n })).data.id);
  for (const a of authorIds) await upload(a);
  const batch = (await api('POST', '/api/admin/batches', { name: 'TEST-fun' })).data;
  const qIds = [];
  for (const t of ['Q1', 'Q2', 'Q3']) {
    const q = (await api('POST', `/api/admin/batches/${batch.id}/questions`, { text: t, options: ['A', 'B', 'C'], correctIndex: 1 })).data;
    qCorrect[q.id] = q.correctIndex; qIds.push(q.id);
  }

  // ---------------------------------------------------------------------------------------------------
  console.log('\n[1] Podio sin spoiler, con empate en el 2º (5 jugadores, 3 fotos)');
  const tv = client('tv');
  const P = ['Uno', 'Dos', 'Tres', 'Cuatro', 'Cinco'].map(n => client('player', n));
  await Promise.all([tv.ready, ...P.map(p => p.ready)]);
  await sleep(300);
  await api('POST', '/api/game/start', { mode: 'photos' });
  await sleep(200);
  // Uno 9, Dos 6, Tres 6 (tie), Cuatro 3, Cinco 0 (no answers)
  const plan1 = [['right', 'right', 'right', 'right', null], ['right', 'right', 'wrong', 'wrong', null], ['right', 'wrong', 'right', 'wrong', null]];
  let from;
  await play(P, plan1, {
    beforeReveal: async (r) => { if (r === 2) from = mark([tv, ...P]); },
    afterReveal: async (r) => {
      if (r === 1) check((await pub()).players.every(p => typeof p.score === 'number'), 'rondas intermedias: el ranking sigue siendo público');
      if (r === 2) {
        const st = await pub();
        check(st.scoresHidden === true, 'última revelación: scoresHidden');
        check(leaks([tv, ...P], from).length === 0, 'última revelación: ningún socket recibe ranking ni puntuaciones', leaks([tv, ...P], from));
        const pl = await pubLeak([]);
        check(pl.length === 0, 'última revelación: /api/state (público y admin) sin puntuaciones', pl);
        check(P[0].last.vote_result && P[0].last.vote_result.points === 3, 'el jugador sí recibe su resultado de la ronda (+3)');
      }
    },
  });
  const histBefore = (await api('GET', '/api/admin/history')).data.games.length;
  from = mark([tv, ...P]);
  await api('POST', '/api/game/finish');
  await sleep(300);
  check(tv.events.slice(from.get(tv)).some(e => e.ev === 'game_finished'), 'game_finished emitido');
  check(leaks([tv, ...P], from).length === 0, 'fin de partida: ningún socket recibe ranking ni puestos', leaks([tv, ...P], from));
  let st = await pub();
  check(st.podium && st.podium.step === 0 && st.podium.total === 3 && st.podium.revealed.length === 0, 'podio vacío con 3 escalones', st.podium);
  check((await pubLeak([])).length === 0, 'fin de partida: /api/state sin puntuaciones');
  check((await api('GET', '/api/admin/history')).data.games.length === histBefore, 'no se archiva antes del podio (el historial mostraría el ranking)');
  check((await api('POST', '/api/admin/gallery')).status === 409, 'galería antes de revelar el podio -> 409');

  // Step 1 (3rd place) with a double click
  from = mark([tv, ...P]);
  const [a1, a2] = await Promise.all([api('POST', '/api/game/podium'), api('POST', '/api/game/podium')]);
  check(a1.status === 200 && a2.status === 200 && (a1.data.pending || a2.data.pending), 'doble clic durante el redoble: el segundo se ignora', [a1.data, a2.data]);
  await sleep(300);
  const drum = tv.events.slice(from.get(tv)).filter(e => e.ev === 'podium_drumroll');
  check(drum.length === 1 && drum[0].data.place === 3, 'un solo redoble, para el 3º, sin jugadores', drum.map(e => e.data));
  check(leaks([tv, ...P], from).length === 0, 'durante el redoble nadie recibe el puesto');
  await sleep(DRUM);
  st = await pub();
  check(st.podium.step === 1 && st.podium.revealed.length === 1 && st.podium.revealed[0].place === 3, 'paso 1: solo el 3º revelado', st.podium);
  check(st.podium.revealed[0].players.map(p => p.name).join() === 'Cuatro' && st.podium.revealed[0].score === 3, '3º = Cuatro (3 pts)', st.podium.revealed[0]);
  check(leaks([tv, ...P], from, [3]).length === 0, 'paso 1: los sockets solo reciben el 3º', leaks([tv, ...P], from, [3]));
  check((await pubLeak([3])).length === 0, 'paso 1: /api/state sin puntuaciones ni otros puestos', await pubLeak([3]));
  const steps1 = tv.events.slice(from.get(tv)).filter(e => e.ev === 'podium_step');
  check(steps1.length === 1 && steps1[0].data.group.players.length === 1, 'podium_step lleva solo el escalón revelado');

  // Reconnections in the middle of the podium (TV and a player on the 2nd step)
  console.log('    reconexión de TV y móvil a mitad del podio');
  tv.s.close(); P[1].s.close();
  const tv2 = client('tv'); const dos2 = client('player', 'Dos');
  await Promise.all([tv2.ready, dos2.ready]); await sleep(300);
  check(tv2.last.state_update && tv2.last.state_update.podium.step === 1 && tv2.last.state_update.podium.revealed.length === 1, 'TV reconectada: recupera el paso (solo el 3º)', tv2.last.state_update && tv2.last.state_update.podium);
  check(!dos2.events.some(e => e.ev === 'final_result') && leaks([tv2, dos2], new Map(), [3]).length === 0, 'móvil reconectado: sin su puesto ni puntuaciones todavía');

  from = mark([tv2, dos2, P[0], P[2], P[3], P[4]]);
  await api('POST', '/api/game/podium'); await sleep(DRUM);
  st = await pub();
  const g2 = st.podium.revealed.find(g => g.place === 2);
  check(st.podium.step === 2 && g2 && g2.players.map(p => p.name).sort().join() === 'Dos,Tres' && g2.score === 6, 'paso 2: empate Dos y Tres juntos en el 2º (6 pts)', g2);
  check(leaks([tv2, dos2, P[0], P[2], P[3], P[4]], from, [2, 3]).length === 0, 'paso 2: nadie recibe el 1º', leaks([tv2, dos2, P[0], P[2], P[3], P[4]], from, [2, 3]));
  check((await pubLeak([2, 3])).length === 0, 'paso 2: /api/state sin el 1º ni puntuaciones');
  // a player that reloads now sees their step in the state
  const tres2 = client('player', 'Tres'); await tres2.ready; await sleep(300);
  check(tres2.last.state_update.podium.revealed.some(g => g.place === 2 && g.players.some(p => p.id === 'fun-Tres')), 'móvil que recarga ve su escalón (2º) en el estado');
  tres2.s.close();

  from = mark([tv2, dos2, P[0]]);
  await api('POST', '/api/game/podium'); await sleep(DRUM);
  st = await pub();
  check(st.podium.done && !st.scoresHidden && st.podium.revealed.find(g => g.place === 1).players[0].name === 'Uno', 'paso 3: 1º Uno; las puntuaciones vuelven a ser públicas', st.podium);
  check(st.players.find(p => p.id === 'fun-Uno').score === 9, '/api/state con puntuaciones tras el 1º');
  const fr = dos2.events.find(e => e.ev === 'final_result');
  check(fr && fr.data.place === 2 && fr.data.score === 6, 'final_result propio tras el 1º (Dos: 2º, 6 pts)', fr && fr.data);
  const fr5 = P[4].events.find(e => e.ev === 'final_result');
  check(fr5 && fr5.data.place === 4 && fr5.data.podium === false, 'quien no está en el podio recibe su puesto al salir el 1º (Cinco: 4º)', fr5 && fr5.data);
  check(fr && fr.data.rounds === 3 && fr.data.correct === 2 && fr.data.photoCorrect === 2 && fr.data.photoRounds === 3 && fr.data.questionRounds === 0, 'resumen: aciertos 2/3, en fotos 2/3', fr && fr.data);
  check(fr && fr.data.maxStreak === 2, 'resumen: racha máxima 2 (Dos: ✓ ✓ ✗)', fr && fr.data.maxStreak);
  check((await api('GET', '/api/admin/history')).data.games.length === histBefore + 1, 'archivada al revelar el 1º');
  const late = client('player', 'Cuatro'); await late.ready; await sleep(300);
  check(late.events.some(e => e.ev === 'final_result' && e.data.place === 3), 'móvil que entra tras el 1º recibe su resultado (Cuatro: 3º)');
  late.s.close();
  await api('POST', '/api/game/podium'); await sleep(200);
  st = await pub();
  check(st.podium.ranking === true, 'último paso: ranking completo');
  check((await api('POST', '/api/game/podium')).status === 400, 'podio completo: otro paso -> 400');
  check((await api('GET', '/api/admin/history')).data.games.length === histBefore + 1, 'archivada una sola vez');

  // ---------------------------------------------------------------------------------------------------
  console.log('\n[2] Galería');
  const g = (await api('POST', '/api/admin/gallery')).data;
  check(g.token && g.token.length >= 32 && Buffer.from(g.token, 'base64url').length >= 16, 'token aleatorio de al menos 128 bits', g.token);
  check(Math.abs(g.expiresAt - g.createdAt - 7 * 86400000) < 1000, 'caduca a los 7 días');
  const get = async (t) => { const r = await fetch(`${BASE}/galeria/${t}`, { headers: { 'User-Agent': UA } }); return { status: r.status, body: await r.text(), robots: r.headers.get('x-robots-tag') }; };
  let page = await get(g.token);
  check(page.status === 200 && /noindex/.test(page.robots) && /<meta name="robots" content="noindex/.test(page.body), 'token válido: 200 con noindex (cabecera y meta)');
  check((page.body.match(/<figure>/g) || []).length === 3 && /Ana/.test(page.body) && /Bruno/.test(page.body) && /3 puntos/.test(page.body), 'fotos de la partida con autor y puntos');
  check(/Uno/.test(page.body) && /Dos<br>Tres/.test(page.body) && /Cuatro/.test(page.body) && !/Cinco/.test(page.body), 'podio top 3 (empate incluido) sin el resto de jugadores');
  check(!/Q1|Q2|Q3|Rita|pregunta/i.test(page.body.replace(/<style>[\s\S]*?<\/style>/, '')), 'sin preguntas ni respuestas');
  const na = await get('x'.repeat(32));
  check(na.status === 404 && /Galería no disponible/.test(na.body) && /noindex/.test(na.robots), 'token inventado: 404 «Galería no disponible»');
  check((await get('corto')).status === 404 && (await get('x'.repeat(30) + '.png')).status === 404 && (await get('%3Cscript%3E' + 'x'.repeat(30))).status === 404, 'token mal formado: 404');
  const g2tok = (await api('POST', '/api/admin/gallery')).data.token;
  check((await api('GET', '/api/admin/gallery')).data.links.length === 2, 'el admin ve los enlaces activos');
  check((await api('DELETE', `/api/admin/gallery/${g2tok}`)).status === 200, 'revocar');
  const rev = await get(g2tok);
  check(rev.status === 404 && rev.body === na.body, 'token revocado: mismo 404 sin pistas');
  check((await api('GET', '/api/admin/gallery')).data.links.length === 1, 'el revocado ya no aparece');
  db.prepare('UPDATE gallery_links SET expires_at = ? WHERE token = ?').run(Date.now() - 1000, g.token);
  const exp = await get(g.token);
  check(exp.status === 404 && exp.body === na.body, 'token caducado: mismo 404 sin pistas');
  db.prepare('UPDATE gallery_links SET expires_at = ? WHERE token = ?').run(Date.now() + 86400000, g.token);
  check((await get(g.token)).status === 200, '(restaurado) vuelve a verse');
  check((await fetch(`${BASE}/api/admin/gallery`, { method: 'POST', headers: { 'User-Agent': UA } })).status === 401, 'crear galería sin token de admin -> 401');

  // ---------------------------------------------------------------------------------------------------
  console.log('\n[3] Menos de 3 jugadores: solo los escalones necesarios');
  for (const p of [tv2, dos2, ...P]) p.s.close();
  await api('POST', '/api/game/reset');
  // two players only: the others from [1] are merged into Uno (they'd otherwise stay as 0-point players)
  const all = (await adminState()).players.map(p => p.id);
  await api('POST', '/api/admin/players/merge', { targetId: 'fun-Uno', sourceIds: all.filter(id => id !== 'fun-Uno' && id !== 'fun-Dos') });
  const two = ['Uno', 'Dos'].map(n => client('player', n));
  await Promise.all(two.map(p => p.ready)); await sleep(200);
  await api('POST', '/api/game/start', { mode: 'photos' }); await sleep(150);
  await play(two, [['right', 'wrong'], ['right', 'wrong'], ['right', 'wrong']]);
  await api('POST', '/api/game/finish'); await sleep(150);
  check((await pub()).podium.total === 2, '2 jugadores con puntos distintos: 2 escalones');
  await api('POST', '/api/game/reset');
  await api('POST', '/api/game/start', { mode: 'photos' }); await sleep(150);
  await play(two, [['right', 'right'], ['wrong', 'wrong'], [null, null]]);
  await api('POST', '/api/game/finish'); await sleep(150);
  st = await pub();
  check(st.podium.total === 1, 'empate total: un solo escalón', st.podium);
  await api('POST', '/api/game/podium'); await sleep(DRUM);
  st = await pub();
  check(st.podium.done && st.podium.revealed[0].players.length === 2, 'los dos comparten el 1º');

  // ---------------------------------------------------------------------------------------------------
  console.log('\n[4] Racha: fotos y preguntas, fallos, no responder y fusión');
  await api('POST', '/api/game/reset');
  const R = ['Rita', 'Rafa', 'Rosa'].map(n => client('player', n));
  await Promise.all(R.map(p => p.ready)); await sleep(200);
  await api('POST', '/api/game/start', { mode: 'mixed', questionIds: qIds, shuffleQuestions: false }); await sleep(150);
  // 6 rounds: F P F P F P
  // Rita: ✓ ✓ ✓ ✓ ✗ ✓   -> streak 2,3,4 then 0,1 ; max 4
  // Rafa: ✓ ✓ –  ✓ ✓ ✓  -> no answer breaks it: 1,2,0,1,2,3 ; max 3
  // Rosa: ✓ ✗ ✓ ✓ –  ✓  (merged into Rafa later)
  const plan4 = [['right', 'right', 'right'], ['right', 'right', 'wrong'], ['right', null, 'right'], ['right', 'right', 'right'], ['wrong', 'right', null], ['right', 'right', 'right']];
  const expect = { 'fun-Rita': [1, 2, 3, 4, 0, 1], 'fun-Rafa': [1, 2, 0, 1, 2, 3], 'fun-Rosa': [1, 0, 1, 2, 0, 1] };
  const seen = [];
  const canon = (o) => JSON.stringify(Object.keys(o).sort().map(k => [k, o[k]]));
  await play(R, plan4, {
    beforeReveal: async (r) => {
      // answers are in, nothing revealed yet: streaks still those of round r-1
      const s = (await pub()).streaks;
      const want = r === 0 ? {} : Object.fromEntries(Object.entries(expect).map(([id, v]) => [id, v[r - 1]]).filter(([, n]) => n >= 2));
      if (canon(s) !== canon(want)) seen.push(`antes de revelar ronda ${r + 1}: ${JSON.stringify(s)} (esperado ${JSON.stringify(want)})`);
    },
    afterReveal: async (r) => {
      const s = (await pub()).streaks;
      const want = Object.fromEntries(Object.entries(expect).map(([id, v]) => [id, v[r]]).filter(([, n]) => n >= 2));
      if (canon(s) !== canon(want)) seen.push(`tras revelar ronda ${r + 1}: ${JSON.stringify(s)} (esperado ${JSON.stringify(want)})`);
    },
  });
  check(seen.length === 0, 'racha correcta tras cada revelación (solo >= 2) y sin cambios antes de revelar', seen);
  const types = (await adminState()).totalItems;
  check(types === 6, 'partida mixta de 6 rondas (3 fotos + 3 preguntas)');
  // Merge Rosa into Rafa: Rafa keeps his answers where both answered; Rosa's fill Rafa's gaps (round 3)
  await api('POST', '/api/admin/players/merge', { targetId: 'fun-Rafa', sourceIds: ['fun-Rosa'] }); await sleep(200);
  const sm = (await pub()).streaks;
  // Rafa after merge: ✓ ✓ ✓(Rosa) ✓ ✓ ✓ -> 6
  check(sm['fun-Rafa'] === 6 && !('fun-Rosa' in sm), 'fusión: la racha se recalcula con las respuestas movidas (Rafa 6)', sm);
  await api('POST', '/api/game/finish'); await sleep(150);
  for (let i = 0; i < 3; i++) { await api('POST', '/api/game/podium'); await sleep(DRUM); }
  const fRafa = R[1].events.filter(e => e.ev === 'final_result').pop();
  check(fRafa && fRafa.data.maxStreak === 6 && fRafa.data.correct === 6 && fRafa.data.photoCorrect === 3 && fRafa.data.questionCorrect === 3 && fRafa.data.questionRounds === 3,
    'resumen tras la fusión: 6/6, racha 6, 3/3 en fotos y 3/3 en preguntas', fRafa && fRafa.data);
  const fRita = R[0].events.filter(e => e.ev === 'final_result').pop();
  check(fRita && fRita.data.maxStreak === 4 && fRita.data.correct === 5 && fRita.data.photoCorrect === 2 && fRita.data.questionCorrect === 3, 'resumen de Rita: 5/6, racha máxima 4, fotos 2/3, preguntas 3/3', fRita && fRita.data);

  // ---------------------------------------------------------------------------------------------------
  console.log('\n[5] Reacciones');
  await api('POST', '/api/game/reset');
  const tv3 = client('tv'); const other = client(); // other = a non-TV, non-player socket (e.g. a phone before joining)
  await Promise.all([tv3.ready, other.ready]); await sleep(200);
  const reactions = () => tv3.events.filter(e => e.ev === 'reaction');
  const react = (c, emoji) => c.s.emit('reaction', { emoji });
  await api('POST', '/api/game/start', { mode: 'photos' }); await sleep(200);
  react(R[0], '😂'); await sleep(300);
  check(reactions().length === 0, 'rechazada en fase de voto');
  await answer(R[0], 'right'); await api('POST', '/api/game/reveal'); await sleep(200);
  for (const bad of ['💩', '<img src=x onerror=alert(1)>', '', 5, null]) R[0].s.emit('reaction', { emoji: bad });
  R[0].s.emit('reaction', '😂'); R[0].s.emit('reaction');
  await sleep(300);
  check(reactions().length === 0, 'rechazada con emoji fuera de lista o mal formada');
  react(other, '👏'); await sleep(200);
  check(reactions().length === 0, 'rechazada de un socket que no se ha unido como jugador');
  react(R[0], '😂'); await sleep(200);
  check(reactions().length === 1 && reactions()[0].data.emoji === '😂' && reactions()[0].data.name === 'Rita', 'aceptada al revelar: llega a la TV con emoji y nombre');
  check(!R[1].events.some(e => e.ev === 'reaction') && !other.events.some(e => e.ev === 'reaction'), 'solo la TV recibe las reacciones');
  react(R[0], '😮'); await sleep(200);
  check(reactions().length === 1, 'por encima de 1 cada 1,5 s por jugador: descartada');
  await sleep(1400); react(R[0], '😮'); await sleep(200);
  check(reactions().length === 2, 'pasados 1,5 s se acepta otra');
  // Global cap: 14 players react at once -> at most 10 per second reach the TV
  const many = Array.from({ length: 14 }, (_, i) => client('player', 'Fan' + i));
  await Promise.all(many.map(p => p.ready)); await sleep(1100); // a fresh one-second window
  const before = reactions().length;
  many.forEach(p => react(p, '👏')); await sleep(500);
  check(reactions().length - before === 10, `tope global: 10 de 14 en el mismo segundo (${reactions().length - before})`);
  // Name is plain text from the DB (sanitised on join), never interpreted
  const evil = client('player', 'Eve<script>x</script>'); await evil.ready; await sleep(1200);
  react(evil, '📸'); await sleep(200);
  const er = reactions().pop();
  check(er && er.data.emoji === '📸' && !/[<>]/.test(er.data.name), 'el nombre llega como texto sin etiquetas', er && er.data);

  // Emoji set: the fixed one plus the active theme's; a theme change applies live (state broadcast)
  const FIXED = ['😂', '😮', '😍', '👏', '🙈', '📸', '😭', '🤦'];
  const XMAS = ['🎄', '🎅', '🎁', '⛄'], HALLOWEEN = ['🎃', '👻', '🦇', '🕷️'];
  const theme0 = (await pub()).theme;
  const lastEmojis = (c) => { const st = c.events.filter(e => e.ev === 'state_update').pop(); return st && st.data.reactions && st.data.reactions.emojis; };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const byTheme = { none: FIXED, navidad: [...FIXED, ...XMAS], halloween: [...FIXED, ...HALLOWEEN] };
  for (const [t, list] of Object.entries(byTheme)) {
    await api('POST', '/api/admin/theme', { theme: t }); await sleep(300);
    check(same((await pub()).reactions.emojis, list), `temática ${t}: /api/state lleva ${list.join(' ')}`);
    check(same(lastEmojis(R[1]), list), `temática ${t}: el móvil recibe la lista nueva sin recargar`);
  }
  // Fixed set + Navidad: a Christmas emoji is accepted, a Halloween one is dropped silently
  await api('POST', '/api/admin/theme', { theme: 'navidad' }); await sleep(1600);
  let n0 = reactions().length;
  react(R[1], '🎅'); await sleep(250);
  check(reactions().length === n0 + 1 && reactions().pop().data.emoji === '🎅', 'Navidad: 🎅 aceptado');
  await sleep(1600); n0 = reactions().length;
  react(R[1], '🎃'); await sleep(250);
  check(reactions().length === n0, 'Navidad: 🎃 (de Halloween) rechazado');
  await api('POST', '/api/admin/theme', { theme: 'halloween' }); await sleep(1600); n0 = reactions().length;
  react(R[1], '🕷️'); await sleep(250);
  check(reactions().length === n0 + 1, 'Halloween: 🕷️ aceptado');
  await sleep(1600); n0 = reactions().length;
  react(R[1], '🎄'); await sleep(250);
  check(reactions().length === n0, 'Halloween: 🎄 (de Navidad) rechazado');
  await api('POST', '/api/admin/theme', { theme: 'none' }); await sleep(1600); n0 = reactions().length;
  react(R[1], '🎄'); await sleep(250);
  check(reactions().length === n0, 'sin temática: 🎄 rechazado');
  await api('POST', '/api/admin/theme', { theme: theme0 });
  await api('POST', '/api/admin/fx', { reactions: false }); await sleep(1600);
  const b2 = reactions().length;
  react(R[0], '😍'); await sleep(200);
  check(reactions().length === b2, 'desactivadas en Ajustes: descartadas');
  check((await pub()).reactions.enabled === false, '/api/state refleja reactions.enabled = false');
  await api('POST', '/api/admin/fx', { reactions: true });
  check((await api('POST', '/api/admin/fx', { reactions: 'yes' })).status === 400 && (await api('POST', '/api/admin/fx', { sfxVolume: 101 })).status === 400, 'ajustes no válidos -> 400');
  await api('POST', '/api/game/finish'); await sleep(1600);
  react(R[0], '👏'); await sleep(200);
  check(reactions().length === b2 + 1, 'aceptada durante el podio');
  check(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name LIKE '%reaction%'").get().n === 0, 'no se guarda nada en la base de datos');

  // ---------------------------------------------------------------------------------------------------
  console.log('\n[6] Galería sin fotos («Borrar datos»)');
  check((await get(g.token)).status === 200, 'antes: la galería de [2] sigue disponible tras resetear (las fotos siguen ahí)');
  for (const c of [tv3, other, evil, ...many, ...R, ...two]) c.s.close();
  await api('POST', '/api/admin/purge', { includeHistory: false });
  const gone = await get(g.token);
  check(gone.status === 404 && gone.body === na.body, 'tras «Borrar datos»: mismo 404 «Galería no disponible»');

  // cleanup: test batch (never the real ones); tie-break setting as it was
  await api('DELETE', `/api/admin/batches/${batch.id}`);
  await api('POST', '/api/admin/tiebreak', { enabled: tiebreak0 });
  console.log(failures.length ? `\n=== ${failures.length} FALLO(S) ===\n - ${failures.join('\n - ')}` : '\n=== OK ===');
  process.exit(failures.length ? 1 : 0);
})().catch(e => { console.error('Error fatal:', e); process.exit(1); });
