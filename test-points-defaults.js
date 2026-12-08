#!/usr/bin/env node
/**
 * Puntos por defecto (Ajustes) y "Aplicar a todas", por API.
 * Uso (SOLO local; crea, cambia y BORRA datos: hace "Borrar datos" al final):
 *   ADMIN_PASSWORD=xxx node test-points-defaults.js http://localhost:3001
 *
 *  - cambiar los valores por defecto: una foto subida y una pregunta nueva sin points los toman;
 *    las existentes no cambian; una pregunta con points explícito conserva el suyo
 *  - valores no válidos (por defecto y "Aplicar a todas") -> 400 sin cambios
 *  - "Aplicar a todas" cambia exactamente las que tenían otro valor; con partida en curso -> 409
 *  - una partida usa los puntos editados con el PUT de la pregunta (lo que hace la lista de la pestaña Juego)
 *  - los valores por defecto sobreviven a Resetear y a Borrar datos
 */
const BASE = (process.argv[2] || 'http://localhost:3001').replace(/\/$/, '');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
let token = '', failed = 0;
const ok = (name, cond, extra) => { if (!cond) failed++; console.log(`  ${cond ? '✓' : '✗'} ${name}${!cond && extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''}`); };
async function api(method, url, body) {
  const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', 'X-Admin-Token': token }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const state = async () => (await api('GET', '/api/state')).data;
async function upload(authorId) {
  const fd = new FormData();
  fd.append('photo', new Blob([PNG], { type: 'image/png' }), 'p.png');
  fd.append('author_id', String(authorId));
  const res = await fetch(BASE + '/api/upload', { method: 'POST', headers: { 'X-Admin-Token': token }, body: fd });
  return (await res.json()).id;
}
const questions = async () => (await api('GET', '/api/admin/batches')).data.batches.flatMap(b => b.questions);
const Q = (text, extra = {}) => ({ text, options: ['A', 'B'], correctIndex: 0, ...extra });

(async () => {
  token = (await api('POST', '/api/admin/login', { password: process.env.ADMIN_PASSWORD || 'photoquiz' })).data.token;
  if (!token) throw new Error('login');
  if ((await state()).session.state !== 'lobby') await api('POST', '/api/game/reset');
  await api('POST', '/api/admin/points-defaults', { photo: 3, question: 3 });

  console.log('\n[Valores por defecto]');
  const author = (await api('POST', '/api/authors', { name: 'Autor PD' })).data;
  const p1 = await upload(author.id);
  const batch = (await api('POST', '/api/admin/batches', { name: 'test-points-defaults' })).data;
  const q1 = (await api('POST', `/api/admin/batches/${batch.id}/questions`, Q('Antes'))).data;
  ok('con 3 por defecto, foto y pregunta nuevas valen 3', (await state()).photos.find(p => p.id === p1).points === 3 && q1.points === 3);
  let st = await state();
  ok('/api/state publica pointsDefaults { photo: 3, question: 3 }', st.pointsDefaults && st.pointsDefaults.photo === 3 && st.pointsDefaults.question === 3, st.pointsDefaults);

  for (const bad of [0, 11, 2.5, '5', null, -1]) {
    const r = await api('POST', '/api/admin/points-defaults', { photo: bad });
    const r2 = await api('POST', '/api/admin/points-defaults', { question: bad });
    ok(`por defecto ${JSON.stringify(bad)} -> 400`, r.status === 400 && r2.status === 400, [r.status, r2.status]);
  }
  st = await state();
  ok('los 400 no cambiaron nada', st.pointsDefaults.photo === 3 && st.pointsDefaults.question === 3, st.pointsDefaults);

  ok('guardar 7 (fotos) y 9 (preguntas)', (await api('POST', '/api/admin/points-defaults', { photo: 7, question: 9 })).status === 200);
  const p2 = await upload(author.id);
  const q2 = (await api('POST', `/api/admin/batches/${batch.id}/questions`, Q('Después'))).data;
  const q3 = (await api('POST', `/api/admin/batches/${batch.id}/questions`, Q('Explícita', { points: 2 }))).data;
  st = await state();
  ok('foto nueva toma 7', st.photos.find(p => p.id === p2).points === 7);
  ok('pregunta nueva sin points toma 9', q2.points === 9, q2.points);
  ok('pregunta nueva con points 2 conserva 2', q3.points === 2, q3.points);
  ok('la foto existente sigue en 3', st.photos.find(p => p.id === p1).points === 3);
  ok('la pregunta existente sigue en 3', (await questions()).find(q => q.id === q1.id).points === 3);
  ok('guardar solo uno conserva el otro', (await api('POST', '/api/admin/points-defaults', { photo: 6 })).data.pointsDefaults.question === 9);
  await api('POST', '/api/admin/points-defaults', { photo: 7 });

  console.log('\n[Aplicar a todas]');
  for (const bad of [undefined, 'fotos', '', 1]) {
    ok(`target ${JSON.stringify(bad)} -> 400`, (await api('POST', '/api/admin/points-apply', { target: bad })).status === 400);
  }
  const allQ = await questions();
  const expectQ = allQ.filter(q => q.points !== 9).length;
  let r = await api('POST', '/api/admin/points-apply', { target: 'questions' });
  ok(`preguntas: cambia exactamente las que no valían 9 (${expectQ})`, r.status === 200 && r.data.changed === expectQ, r.data);
  ok('todas las preguntas valen 9', (await questions()).every(q => q.points === 9));
  st = await state();
  const expectP = st.photos.filter(p => p.points !== 7).length;
  const photosBefore = st.photos.length;
  r = await api('POST', '/api/admin/points-apply', { target: 'photos' });
  ok(`fotos: cambia exactamente las que no valían 7 (${expectP})`, r.status === 200 && r.data.changed === expectP, r.data);
  st = await state();
  ok('todas las fotos valen 7 y no se pierde ninguna', st.photos.length === photosBefore && st.photos.every(p => p.points === 7));
  r = await api('POST', '/api/admin/points-apply', { target: 'photos' });
  ok('repetir: 0 cambiadas', r.data.changed === 0, r.data);

  console.log('\n[Partida con puntos editados (PUT de la pestaña Juego)]');
  const q = (await questions()).find(x => x.id === q1.id);
  await api('PUT', `/api/admin/questions/${q.id}`, { text: q.text, options: q.options, correctIndex: q.correctIndex, points: 4 });
  const start = await api('POST', '/api/game/start', { mode: 'questions', questionIds: [q.id], shuffleQuestions: false });
  ok('partida empezada', start.status === 200, start.data);
  ok('la ronda vale 4 (el valor editado)', (await state()).roundPoints === 4);
  ok('"Aplicar a todas" con partida en curso -> 409', (await api('POST', '/api/admin/points-apply', { target: 'questions' })).status === 409);
  ok('cambiar los valores por defecto en partida sí se permite', (await api('POST', '/api/admin/points-defaults', { question: 8 })).status === 200);
  ok('...y no cambia la ronda en curso', (await state()).roundPoints === 4);

  console.log('\n[Los valores por defecto se conservan]');
  await api('POST', '/api/game/reset');
  st = await state();
  ok('tras Resetear: 7 / 8', st.pointsDefaults.photo === 7 && st.pointsDefaults.question === 8, st.pointsDefaults);
  await api('POST', '/api/admin/purge', { includeHistory: false });
  st = await state();
  ok('tras Borrar datos: 7 / 8', st.pointsDefaults.photo === 7 && st.pointsDefaults.question === 8, st.pointsDefaults);

  await api('DELETE', `/api/admin/batches/${batch.id}`);
  await api('POST', '/api/admin/points-defaults', { photo: 3, question: 3 });
  console.log(failed ? `\n=== ${failed} FALLOS ===` : '\n=== OK ===');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
