#!/usr/bin/env node
/**
 * Desempate por rapidez, por sockets y API (sin navegador).
 * Uso (SOLO local, servidor VACÍO y BD aislada; crea y BORRA datos: hace «Borrar datos» al final):
 *   ADMIN_PASSWORD=xxx DB=/ruta/a/data/quiz.db node test-tiebreak.js http://localhost:3001
 *
 *  1. Activado (por defecto): Ana, Bea y Ciro aciertan todo (mismos puntos) a distinta velocidad -> 1º, 2º y 3º,
 *     con «tiebreak» en el podio, el ranking final, «Has quedado» (podium_step / final_result), el historial y la
 *     galería; Dani (falla todo) y Eva (no contesta), sin aciertos, comparten el 4º.
 *     Sin filtraciones desde la última revelación hasta el 1º: ni puntos, ni puestos, ni «tiebreak» en
 *     players_update / state_update / revealed / game_finished / redoble, ni en /api/state (pública y con token).
 *  2. Empate total de tiempos (elapsed_ms igualados en la BD): Ana y Bea comparten el 1º; Ciro 2º.
 *  3. Desactivado: los tres comparten el 1º (comportamiento anterior), sin «tiebreak».
 *  4. Ajuste: por defecto activado, 400 con valor no booleano, 409 con los resultados en pantalla, sobrevive a
 *     reset y a «Borrar datos».
 */
const { io } = require('socket.io-client');
const Database = require('better-sqlite3');

const BASE = (process.argv[2] || 'http://localhost:3001').replace(/\/$/, '');
const PASS = process.env.ADMIN_PASSWORD;
const DB_FILE = process.env.DB;
const UA = 'Mozilla/5.0 PhotoQuizTiebreakTest/1.0';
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

function client(kind, name) {
  const s = io(BASE, { transports: ['websocket'], extraHeaders: { 'User-Agent': UA }, forceNew: true });
  const c = { s, name, id: name ? `tb-${name}` : null, events: [] };
  s.onAny((ev, data) => c.events.push({ ev, data }));
  c.ready = new Promise(r => s.on('connect', r)).then(() => {
    if (kind === 'tv') s.emit('tv_join');
    if (name) s.emit('join', { playerId: c.id, name });
  });
  return c;
}
const ack = (c, ev, payload) => new Promise(r => c.s.timeout(3000).emit(ev, { playerId: c.id, ...payload }, (e, res) => r(e ? { ok: false } : res)));
async function vote(c, right) {
  const st = await adminState();
  const ok = st.currentPhoto.author_id;
  return ack(c, 'vote', { authorId: right ? ok : st.authors.find(a => a.id !== ok).id, photoId: st.currentPhoto.id });
}
const hasRankInfo = (p) => p.score !== undefined || p.place !== undefined || p.tiebreak !== undefined;
// Anything giving the order away, received since `from`
function leaks(clients, from, allowedPlaces) {
  const out = [];
  for (const c of clients) {
    for (const e of c.events.slice(from.get(c))) {
      const d = e.data || {}, who = c.name || 'tv';
      if (e.ev === 'players_update' && d.players.some(hasRankInfo)) out.push(`${who}: players_update con puntos/puesto`);
      if (e.ev === 'state_update' && (d.players || []).some(hasRankInfo)) out.push(`${who}: state_update con puntos/puesto`);
      if (e.ev === 'state_update' && d.podium && d.podium.revealed.some(g => !allowedPlaces.includes(g.place))) out.push(`${who}: puestos sin revelar`);
      if (e.ev === 'revealed' && d.ranking) out.push(`${who}: revealed con ranking`);
      if (e.ev === 'game_finished' && Object.keys(d).length) out.push(`${who}: game_finished con datos`);
      if (e.ev === 'podium_drumroll' && (d.group || d.players)) out.push(`${who}: redoble con jugadores`);
      if (e.ev === 'podium_step' && !allowedPlaces.includes(d.place)) out.push(`${who}: podium_step del ${d.place}º`);
      if (e.ev === 'final_result') out.push(`${who}: final_result antes del 1º`);
    }
  }
  return out;
}
const restLeak = async () => {
  const a = await adminState(), p = await pub();
  return [...a.players, ...p.players].some(hasRankInfo);
};

// Plays `rounds` photo rounds: Ana, Bea and Ciro right (at 50 / 450 / 850 ms), Dani wrong, Eva no answer
async function play(P, rounds, opts = {}) {
  await api('POST', '/api/game/start', { mode: 'photos' });
  for (let r = 0; r < rounds; r++) {
    await sleep(50); await vote(P.Ana, true);
    await sleep(400); await vote(P.Bea, true);
    await sleep(400); await vote(P.Ciro, true);
    await vote(P.Dani, false);
    if (r === rounds - 1 && opts.beforeLastReveal) await opts.beforeLastReveal();
    await api('POST', '/api/game/reveal');
    await sleep(200);
    if (r < rounds - 1) { await sleep(900); await api('POST', '/api/game/next'); await sleep(100); }
  }
  await sleep(900);
  await api('POST', '/api/game/finish');
  await sleep(300);
}
async function podiumAll() {
  const steps = [];
  for (let i = 0; i < 3; i++) {
    const r = await api('POST', '/api/game/podium');
    if (r.status !== 200) break;
    await sleep(DRUM);
    steps.push(r.data);
    if ((await adminState()).podium.done) break;
  }
  return steps;
}

(async () => {
  if (!PASS || !DB_FILE) { console.error('Faltan ADMIN_PASSWORD y DB'); process.exit(2); }
  if (/photo-quiz\.cmos486\.es/.test(BASE)) { console.error('ABORTADO: solo contra instancias locales'); process.exit(2); }
  token = (await api('POST', '/api/admin/login', { password: PASS })).data.token;
  const st0 = await adminState();
  if (st0.authors.length || st0.photos.length || st0.players.length || st0.session.state !== 'lobby') {
    console.error('ABORTADO: el servidor debe estar vacío (prueba solo para local)'); process.exit(3);
  }
  const db = new Database(DB_FILE);
  const setup = async () => {
    for (const n of ['Autor A', 'Autor B']) {
      const a = (await api('POST', '/api/authors', { name: n })).data;
      const fd = new FormData();
      fd.append('photo', new Blob([PNG], { type: 'image/png' }), 'p.png');
      fd.append('author_id', String(a.id));
      await fetch(BASE + '/api/upload', { method: 'POST', headers: { 'X-Admin-Token': token, 'User-Agent': UA }, body: fd });
    }
  };

  console.log('\n[Ajuste]');
  check(st0.tiebreak === true && (await pub()).tiebreak === true, 'activado por defecto (en /api/state)');
  check((await api('POST', '/api/admin/tiebreak', { enabled: 'si' })).status === 400, 'valor no booleano: 400');
  await setup();
  const tv = client('tv');
  const P = Object.fromEntries(['Ana', 'Bea', 'Ciro', 'Dani', 'Eva'].map(n => [n, client('player', n)]));
  const all = [tv, ...Object.values(P)];
  await Promise.all(all.map(c => c.ready));
  await sleep(300);

  console.log('\n[1. Activado: mismos puntos, distinta velocidad]');
  let from;
  await play(P, 2, { beforeLastReveal: async () => { from = new Map(all.map(c => [c, c.events.length])); } });
  check((await api('POST', '/api/admin/tiebreak', { enabled: false })).status === 409, 'cambiar el ajuste con los resultados en pantalla: 409');
  check(leaks(all, from, []).length === 0, 'última revelación y fin: nada con puntos, puestos ni desempate', leaks(all, from, []));
  check(!(await restLeak()), '/api/state (pública y con token) sin puntos ni puestos antes del podio');
  const steps = [];
  for (let i = 0; i < 3; i++) {
    const r = await api('POST', '/api/game/podium');
    await sleep(DRUM);
    const place = 3 - i;
    const allowed = [3, 2, 1].filter(p => p >= place);
    // Once the 1st is out the scores are public again: then only the podium steps are checked
    const lk = leaks(all, from, allowed).filter(x => place > 1 || /podium_step|puestos sin revelar/.test(x));
    check(lk.length === 0, `paso ${i + 1} (${place}º): solo llega su escalón`, lk);
    from = new Map(all.map(c => [c, place > 1 ? from.get(c) : c.events.length]));
    if (place > 1) check(!(await restLeak()), `paso ${i + 1}: /api/state sigue sin puntos ni puestos`);
    const ev = tv.events.filter(e => e.ev === 'podium_step').pop();
    steps.push(ev && ev.data.group);
    void r;
  }
  const names = (g) => g ? g.players.map(p => p.name).join('+') : null;
  check(names(steps[0]) === 'Ciro' && names(steps[1]) === 'Bea' && names(steps[2]) === 'Ana', `podio: 3º Ciro, 2º Bea, 1º Ana (${steps.map(names).join(', ')})`);
  check(steps.every(g => g && g.tiebreak === true && g.score === steps[2].score), 'podio: mismos puntos y nota de desempate en los tres escalones', steps);
  const fr = Object.fromEntries(Object.entries(P).map(([n, c]) => [n, (c.events.filter(e => e.ev === 'final_result').pop() || {}).data]));
  check(fr.Ana.place === 1 && fr.Bea.place === 2 && fr.Ciro.place === 3, '«Has quedado» / resumen: Ana 1º, Bea 2º, Ciro 3º', { Ana: fr.Ana, Bea: fr.Bea, Ciro: fr.Ciro });
  check(fr.Dani.place === 4 && fr.Eva.place === 4, 'sin aciertos (Dani falla, Eva no contesta): comparten el 4º', { Dani: fr.Dani && fr.Dani.place, Eva: fr.Eva && fr.Eva.place });
  const fin = await adminState();
  const rk = Object.fromEntries(fin.players.map(p => [p.name, p]));
  check(fin.players.map(p => p.name).slice(0, 3).join(',') === 'Ana,Bea,Ciro', 'ranking final en orden Ana, Bea, Ciro', fin.players.map(p => p.name));
  check(rk.Ana.place === 1 && rk.Bea.place === 2 && rk.Ciro.place === 3 && rk.Ana.tiebreak && rk.Bea.tiebreak && rk.Ciro.tiebreak, 'ranking final: puestos 1-2-3 con nota de desempate', rk);
  check(!rk.Dani.tiebreak && !rk.Eva.tiebreak && rk.Dani.place === 4, 'ranking final: Dani y Eva 4º sin nota', { Dani: rk.Dani, Eva: rk.Eva });
  const hist = (await api('GET', '/api/admin/history')).data.games[0];
  const hp = Object.fromEntries(hist.players.map(p => [p.player_name, p]));
  check(hp.Ana.position === 1 && hp.Bea.position === 2 && hp.Ciro.position === 3 && hp.Dani.position === 4 && hp.Eva.position === 4, 'historial: puestos 1, 2, 3, 4, 4', hist.players);
  check(hp.Ana.tiebreak === 1 && hp.Ciro.tiebreak === 1 && hp.Dani.tiebreak === 0, 'historial: nota de desempate en los decididos por rapidez');
  const gl = await api('POST', '/api/admin/gallery');
  const html = await (await fetch(`${BASE}/galeria/${gl.data.token}`, { headers: { 'User-Agent': UA } })).text();
  check(gl.status === 200 && (html.match(/desempate por rapidez/g) || []).length === 3 && html.indexOf('Ana') >= 0, 'galería: podio con los tres desempates', gl.status);

  console.log('\n[2. Empate total de tiempos]');
  await api('POST', '/api/game/reset');
  check((await adminState()).tiebreak === true, 'el ajuste sobrevive al reset');
  await sleep(300);
  await play(P, 2, {
    beforeLastReveal: async () => {
      // Bea's times = Ana's, round by round (same average)
      for (const v of db.prepare('SELECT photo_id, elapsed_ms FROM votes WHERE player_id = ?').all(P.Ana.id)) {
        db.prepare('UPDATE votes SET elapsed_ms = ? WHERE player_id = ? AND photo_id = ?').run(v.elapsed_ms, P.Bea.id, v.photo_id);
      }
    },
  });
  await podiumAll();
  const t2 = Object.fromEntries((await adminState()).players.map(p => [p.name, p]));
  check(t2.Ana.place === 1 && t2.Bea.place === 1 && t2.Ciro.place === 2, 'Ana y Bea, mismos puntos y mismo tiempo: comparten el 1º; Ciro 2º', t2);
  check(t2.Ana.tiebreak && t2.Bea.tiebreak && t2.Ciro.tiebreak, 'nota de desempate (el 1º y el 2º se separan por rapidez)');
  const g2 = (await adminState()).podium.revealed;
  check(g2.find(g => g.place === 1).players.length === 2, 'podio: Ana y Bea en el mismo escalón', g2);

  console.log('\n[3. Desactivado: comportamiento anterior]');
  await api('POST', '/api/game/reset');
  check((await api('POST', '/api/admin/tiebreak', { enabled: false })).status === 200 && (await adminState()).tiebreak === false, 'desactivado');
  await sleep(300);
  await play(P, 2);
  const s3 = await podiumAll();
  const t3 = Object.fromEntries((await adminState()).players.map(p => [p.name, p]));
  check(t3.Ana.place === 1 && t3.Bea.place === 1 && t3.Ciro.place === 1 && t3.Dani.place === 2, 'Ana, Bea y Ciro comparten el 1º; Dani y Eva el 2º', t3);
  check(Object.values(t3).every(p => !p.tiebreak), 'sin nota de desempate');
  check(s3.length === 2, `podio con 2 escalones (2 puntuaciones distintas): ${s3.length}`);
  const h3 = (await api('GET', '/api/admin/history')).data.games[0].players;
  check(h3.filter(p => p.position === 1).length === 3 && h3.every(p => !p.tiebreak), 'historial: tres 1º sin nota', h3);

  console.log('\n[4. Borrar datos]');
  await api('POST', '/api/game/reset');
  await api('POST', '/api/admin/purge', { includeHistory: false });
  check((await adminState()).tiebreak === false, 'el ajuste (desactivado) sobrevive a «Borrar datos»');
  await api('POST', '/api/admin/tiebreak', { enabled: true });
  check((await adminState()).tiebreak === true, 'reactivado (valor por defecto restaurado)');

  all.forEach(c => c.s.close());
  db.close();
  console.log(failures.length ? `\n=== ${failures.length} FALLO(S) ===\n - ${failures.join('\n - ')}` : '\n=== OK ===');
  process.exit(failures.length ? 1 : 0);
})().catch(e => { console.error('Error fatal:', e); process.exit(1); });
