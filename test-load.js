/**
 * Test de carga para Photo Quiz
 * Simula 30 jugadores conectándose, votando (fotos) / respondiendo (preguntas) y midiendo latencia.
 *
 * Uso: node test-load.js [url] [numPlayers] [mode]
 *   url: URL del servidor Socket.io (default: http://localhost:3001)
 *   numPlayers: número de jugadores simulados (default: 30)
 *   mode: photos | mixed | questions. Si se indica junto con ADMIN_PASSWORD, el propio script
 *         empieza la partida en ese modo (con todos los lotes; si no hay ninguno crea el lote
 *         "test-load") y la juega entera (revelar/siguiente/terminar). SOLO contra una instancia
 *         de pruebas: escribe datos.
 *   Sin mode/ADMIN_PASSWORD: espera a que el admin empiece y responde a cada ronda (foto o
 *   pregunta) que se juegue hasta que termine la partida.
 *
 *   mode mixed-select: partida mixta eligiendo preguntas sueltas de 2 lotes distintos (questionIds)
 *         con questionCount menor que las elegidas; antes comprueba que el servidor rechaza con 400 las
 *         selecciones no válidas. Si no hay 2 lotes con preguntas, crea "test-load" / "test-load-2".
 *   En todos los modos guiados, al final comprueba la secuencia jugada (qué preguntas, cuántas, en qué
 *   orden y el patrón foto/pregunta).
 *
 *   Puntuación (todos los modos guiados): cada jugador apunta lo que responde; tras revelar se comprueba
 *   que el resultado de cada uno es el de la ronda (acierto = puntos de la ronda, fallo = 0) y al final
 *   que su puntuación coincide con la suma. Con los valores por defecto todas las rondas valen 3.
 *
 *   Quinto argumento opcional (con mode y ADMIN_PASSWORD):
 *   points       pone 1, 3, 5, 10, 1, 3… puntos a las fotos y preguntas de la partida, comprueba los 400 de
 *                puntos / speedMode / speedWindow, que speedWindow sin speedMode se ignora y que cambiar los
 *                puntos durante la partida no cambia la ronda en curso. Al final restaura los puntos.
 *   speed[=N]    lo mismo con modo rápido (ventana N s, por defecto 6) y las respuestas repartidas en la
 *                ventana: cada acierto vale entre base/2 y base, uno más tardío nunca vale más que uno
 *                anterior de la misma ronda y los fallos dan 0.
 *
 *   ADMIN_PASSWORD=xxx node test-load.js http://localhost:3001 20 mixed
 *   ADMIN_PASSWORD=xxx node test-load.js http://localhost:3001 14 mixed speed=6
 */

const { io } = require('socket.io-client');

const SERVER_URL = process.argv[2] || 'http://localhost:3001';
const NUM_PLAYERS = parseInt(process.argv[3]) || 30;
const MODE = process.argv[4] || null;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || null;
const DRIVE = !!(MODE && ADMIN_PASSWORD);
const EXTRA = process.argv[5] || '';
const POINTS_TEST = DRIVE && /^(points|speed)/.test(EXTRA);
const SPEED = DRIVE && EXTRA.startsWith('speed') ? (parseInt(EXTRA.split('=')[1], 10) || 6) : 0;
const POINT_CYCLE = [1, 3, 5, 10];
if (EXTRA && !POINTS_TEST) { console.error('quinto argumento: points | speed[=N] (requiere mode y ADMIN_PASSWORD)'); process.exit(1); }
if (MODE && !['photos', 'mixed', 'questions', 'mixed-select'].includes(MODE)) { console.error('mode: photos | mixed | questions | mixed-select'); process.exit(1); }

const stats = {
  connected: 0,
  connectErrors: 0,
  disconnects: 0,
  votesSent: 0,
  answersSent: 0,
  acksOk: 0,
  acksFailed: 0,
  roundsPlayed: 0,
  authorLeaks: [], // public /api/state exposing photo authors it shouldn't
  voteResultsReceived: 0,
  pointErrors: [], // puntos concedidos / puntuación distintos de lo esperado
  awarded: [],     // { key, base, pts, sentAt } de cada acierto (modo rápido)
  played: [],      // secuencia jugada: { type, questionId }
  seqErrors: [],   // diferencias con la secuencia esperada
  connectTimes: [],
  voteTimes: [],
};

const sockets = [];
let authors = [];
let gameState = 'lobby';
let currentPhotoId = null;
let current = null; // último state_update: { state, itemType, question, currentPhotoId, itemIndex, totalItems }
const roundInfo = {};  // key -> { base (puntos anunciados), answer (autor u opción correcta, al revelar) }
const keyOf = (itemType, id) => (itemType === 'question' ? 'q' : 'p') + id;

function randomName() {
  const names = ['Ana', 'Bob', 'Carlos', 'Diana', 'Eva', 'Felix', 'Greta', 'Hugo', 'Irene', 'Juan',
    'Karla', 'Leo', 'Marta', 'Nico', 'Olga', 'Pablo', 'Rita', 'Sam', 'Tina', 'Uri',
    'Vera', 'Will', 'Xena', 'Yago', 'Zara', 'Alex', 'Bea', 'Cris', 'Dan', 'Eli'];
  return names[Math.floor(Math.random() * names.length)] + '_' + Math.floor(Math.random() * 1000);
}

function generateUUID() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

async function fetchAuthors() {
  try {
    const res = await fetch(`${SERVER_URL}/api/state`);
    const data = await res.json();
    authors = data.authors;
    console.log(`Autores disponibles: ${authors.map(a => a.name).join(', ') || 'ninguno'}`);
  } catch (e) {
    console.error('Error obteniendo estado:', e.message);
  }
}

function connectPlayer(index) {
  return new Promise((resolve) => {
    const startTime = Date.now();
    const playerId = generateUUID();
    const name = randomName();

    const socket = io(SERVER_URL, {
      transports: ['websocket', 'polling'],
      reconnection: true,
      timeout: 10000,
    });

    socket.playerId = playerId;
    socket.playerName = name;

    socket.on('connect', () => {
      const connectTime = Date.now() - startTime;
      stats.connected++;
      stats.connectTimes.push(connectTime);
      socket.emit('join', { playerId, name });
      resolve(socket);
    });

    socket.on('connect_error', (err) => {
      stats.connectErrors++;
      console.error(`  [${index}] Error de conexión: ${err.message}`);
      resolve(null);
    });

    socket.on('state_update', (data) => {
      gameState = data.state;
      currentPhotoId = data.currentPhotoId;
      current = data;
      if (Array.isArray(data.authors)) authors = data.authors;
    });

    socket.answers = {}; // key -> { choice, sentAt }
    socket.results = {}; // key -> { correct, points }
    socket.on('vote_result', (data) => {
      stats.voteResultsReceived++;
      socket.results[keyOf(data.itemType, data.itemType === 'question' ? data.questionId : data.photoId)] = { correct: data.correct, points: data.points };
    });
    if (index === 0) socket.on('revealed', (data) => {
      const k = current && keyOf(current.itemType, current.itemType === 'question' ? current.question.id : current.currentPhotoId);
      if (k && roundInfo[k]) roundInfo[k].answer = data.itemType === 'question' ? data.correctIndex : data.authorId;
    });

    socket.on('disconnect', () => {
      stats.disconnects++;
    });

    sockets.push(socket);
  });
}

// Respuesta a la ronda actual: voto de autor (foto) u opción (pregunta). Latencia = ida y vuelta del ack.
function castVote(socket) {
  const startTime = Date.now();
  const done = (err, res) => {
    if (!err && res && res.ok) { stats.acksOk++; stats.voteTimes.push(Date.now() - startTime); } else stats.acksFailed++;
  };
  if (current && current.itemType === 'question' && current.question) {
    const optionIndex = Math.floor(Math.random() * current.question.options.length);
    socket.answers[keyOf('question', current.question.id)] = { choice: optionIndex, sentAt: Date.now() };
    socket.timeout(10000).emit('answer', { playerId: socket.playerId, optionIndex, questionId: current.question.id }, done);
    stats.answersSent++;
    return;
  }
  if (authors.length === 0 || !currentPhotoId) return;
  const randomAuthor = authors[Math.floor(Math.random() * authors.length)];
  socket.answers[keyOf('photo', currentPhotoId)] = { choice: randomAuthor.id, sentAt: Date.now() };
  socket.timeout(10000).emit('vote', { playerId: socket.playerId, authorId: randomAuthor.id, photoId: currentPhotoId }, done);
  stats.votesSent++;
}

// Public /api/state (no admin token) must never carry author_id, except the current photo once revealed
async function checkPublicAuthors(phase) {
  try {
    const d = await (await fetch(`${SERVER_URL}/api/state`)).json();
    const revealedId = d.session.state === 'revealed' && d.currentPhoto ? d.currentPhoto.id : null;
    const leaked = (d.photos || []).filter(p => p.author_id != null).map(p => p.id);
    if (d.currentPhoto && d.currentPhoto.author_id != null && d.currentPhoto.id !== revealedId) leaked.push(d.currentPhoto.id);
    if (leaked.length) stats.authorLeaks.push(`${phase} ronda ${d.itemIndex + 1}: fotos ${[...new Set(leaked)].join(',')}`);
  } catch (e) {
    stats.authorLeaks.push(`${phase}: no se pudo leer /api/state (${e.message})`);
  }
}

const roundKey = () => current && (current.itemType === 'question' ? 'q' + (current.question && current.question.id) : 'p' + current.currentPhotoId);

// --- Admin (solo con ADMIN_PASSWORD + mode) ---
let adminToken = null;
async function admin(method, url, body) {
  const res = await fetch(SERVER_URL + url, {
    method, headers: { 'Content-Type': 'application/json', 'X-Admin-Token': adminToken || '' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${url}: ${data.error || res.status}`);
  return data;
}
// Lo que la partida debe jugar: { photos, questionIds (lista exacta en orden) | pool + count (cualquier orden) }
let expected = null;
async function startGame() {
  adminToken = (await admin('POST', '/api/admin/login', { password: ADMIN_PASSWORD })).token;
  const st = await admin('GET', '/api/state');
  if (st.session.state !== 'lobby') await admin('POST', '/api/game/reset');
  let body = { mode: MODE };
  if (MODE !== 'photos') {
    const need = MODE === 'mixed-select' ? 2 : 1; // lotes con al menos 2 preguntas
    let { batches } = await admin('GET', '/api/admin/batches');
    const usable = () => batches.filter(b => b.questionCount >= (MODE === 'mixed-select' ? 2 : 1));
    for (let n = usable().length; n < need; n++) {
      const name = n === 0 ? 'test-load' : 'test-load-' + (n + 1);
      const b = await admin('POST', '/api/admin/batches', { name });
      for (let i = 1; i <= 3; i++) {
        await admin('POST', `/api/admin/batches/${b.id}/questions`, { text: `Pregunta de prueba ${name} ${i}`, options: ['A', 'B', 'C', 'D'], correctIndex: i % 4 });
      }
      console.log(`  Creado lote "${name}" con 3 preguntas`);
      batches = (await admin('GET', '/api/admin/batches')).batches;
    }
    if (MODE === 'mixed-select') {
      // Preguntas sueltas de 2 lotes distintos (las de posición par de cada uno), y una menos de las elegidas
      const [b1, b2] = usable();
      const chosen = [b1, b2].flatMap(b => b.questions.filter((_, i) => i % 2 === 0).map(q => q.id));
      await checkRejections(chosen[0]);
      body = { mode: 'mixed', questionIds: chosen, questionCount: chosen.length - 1, shuffleQuestions: true };
      expected = { pool: chosen, count: chosen.length - 1 };
      console.log(`  Elegidas ${chosen.length} preguntas de los lotes "${b1.name}" y "${b2.name}", questionCount ${chosen.length - 1}`);
    } else {
      // Solo batchIds (como antes): todas las preguntas de esos lotes, en orden
      const withQ = batches.filter(b => b.questionCount > 0);
      body.batchIds = withQ.map(b => b.id);
      expected = { questionIds: withQ.flatMap(b => b.questions.map(q => q.id)) };
    }
  } else expected = { questionIds: [] };
  if (POINTS_TEST) {
    await setupPoints(expected.questionIds || expected.pool);
    await checkPointRejections();
    if (SPEED) { body.speedMode = true; body.speedWindow = SPEED; }
    else body.speedWindow = 3; // sin speedMode se ignora (aunque no sea válida)
  }
  const r = await admin('POST', '/api/game/start', body);
  if (POINTS_TEST && r.speedMode !== !!SPEED) stats.pointErrors.push(`speedMode de la partida ${r.speedMode}, esperado ${!!SPEED}`);
  expected.photos = r.totalPhotos;
  console.log(`  Partida empezada en modo ${r.mode}: ${r.totalItems} rondas (${r.totalPhotos} fotos + ${r.totalQuestions} preguntas)`);
}

// --- Puntos por ronda ---
const setPoints = {};      // key -> puntos puestos antes de empezar
const restorePoints = [];  // [url, body] para dejar los puntos como estaban
async function setupPoints(questionIds) {
  const st = await admin('GET', '/api/state'); // con token: incluye los puntos de cada foto
  let n = 0;
  if (MODE !== 'questions') for (const p of st.photos) {
    const pts = POINT_CYCLE[n++ % POINT_CYCLE.length];
    restorePoints.push([`/api/photo/${p.id}`, { points: p.points }]);
    await admin('PUT', `/api/photo/${p.id}`, { points: pts });
    setPoints[keyOf('photo', p.id)] = pts;
  }
  const all = (await admin('GET', '/api/admin/batches')).batches.flatMap(b => b.questions);
  for (const id of questionIds || []) {
    const q = all.find(x => x.id === id);
    const pts = POINT_CYCLE[n++ % POINT_CYCLE.length];
    const base = { text: q.text, options: q.options, correctIndex: q.correctIndex };
    restorePoints.push([`/api/admin/questions/${q.id}`, { ...base, points: q.points }]);
    await admin('PUT', `/api/admin/questions/${q.id}`, { ...base, points: pts });
    setPoints[keyOf('question', q.id)] = pts;
  }
  console.log(`  Puntos puestos en ${Object.keys(setPoints).length} rondas (${POINT_CYCLE.join(', ')}…)`);
}
async function expect400(name, method, url, body) {
  const res = await fetch(SERVER_URL + url, { method, headers: { 'Content-Type': 'application/json', 'X-Admin-Token': adminToken }, body: JSON.stringify(body) });
  if (res.status !== 400) stats.pointErrors.push(`rechazo "${name}": HTTP ${res.status} en vez de 400`);
}
async function checkPointRejections() {
  const st = await admin('GET', '/api/state');
  const before = JSON.stringify(st.photos.map(p => p.points));
  const bad = [0, 11, 2.5, '3', null, -1];
  let n = 0;
  if (st.photos[0]) for (const v of bad) { await expect400(`foto points ${JSON.stringify(v)}`, 'PUT', `/api/photo/${st.photos[0].id}`, { points: v }); n++; }
  const { batches } = await admin('GET', '/api/admin/batches');
  const q = batches.flatMap(b => b.questions)[0];
  if (q) {
    const base = { text: q.text, options: q.options, correctIndex: q.correctIndex };
    for (const v of bad) { await expect400(`pregunta points ${JSON.stringify(v)}`, 'PUT', `/api/admin/questions/${q.id}`, { ...base, points: v }); n++; }
    await expect400('pregunta nueva points 11', 'POST', `/api/admin/batches/${q.batch_id}/questions`, { ...base, points: 11 }); n++;
    const after = (await admin('GET', '/api/admin/batches')).batches.flatMap(b => b.questions).find(x => x.id === q.id);
    if (after.points !== q.points) stats.pointErrors.push('un PUT rechazado cambió los puntos de la pregunta');
    if (after.points === undefined) stats.pointErrors.push('la pregunta no trae points');
  }
  const m = MODE === 'mixed-select' ? 'mixed' : MODE;
  for (const [name, extra] of [['speedMode "si"', { speedMode: 'si' }], ['speedMode 1', { speedMode: 1 }],
    ['speedWindow 4', { speedMode: true, speedWindow: 4 }], ['speedWindow 121', { speedMode: true, speedWindow: 121 }],
    ['speedWindow 5.5', { speedMode: true, speedWindow: 5.5 }], ['speedWindow "20"', { speedMode: true, speedWindow: '20' }]]) {
    await expect400(name, 'POST', '/api/game/start', { mode: m === 'photos' ? 'photos' : 'questions', batchIds: m === 'photos' ? undefined : batches.map(b => b.id), ...extra }); n++;
  }
  const st2 = await admin('GET', '/api/state');
  if (JSON.stringify(st2.photos.map(p => p.points)) !== before) stats.pointErrors.push('un PUT rechazado cambió los puntos de una foto');
  if (st2.session.state !== 'lobby') stats.pointErrors.push('una petición rechazada empezó la partida');
  console.log(`  Rechazos 400 de puntos / modo rápido comprobados: ${n}`);
}
// Durante la primera ronda: cambiar sus puntos no cambia la ronda en curso
async function editCurrentRoundPoints() {
  const k = roundKey(), base = current.roundPoints, other = base === 10 ? 9 : 10;
  if (current.itemType === 'question') {
    const q = (await admin('GET', '/api/admin/batches')).batches.flatMap(b => b.questions).find(x => x.id === current.question.id);
    await admin('PUT', `/api/admin/questions/${q.id}`, { text: q.text, options: q.options, correctIndex: q.correctIndex, points: other });
  } else {
    await admin('PUT', `/api/photo/${current.currentPhotoId}`, { points: other });
  }
  await new Promise(r => setTimeout(r, 300));
  if (current.roundPoints !== base) stats.pointErrors.push(`editar puntos en partida cambió la ronda ${k}: ${base} -> ${current.roundPoints}`);
  console.log(`  Ronda en curso: puntos editados a ${other} durante la partida; la ronda sigue valiendo ${current.roundPoints}`);
}
// Tras terminar, las puntuaciones no se publican hasta que el podio revela el 1º: se revela paso a paso
// (redoble de 1,5 s por puesto) comprobando que /api/state no las expone antes.
async function revealPodium() {
  for (let i = 0; i < 4; i++) {
    const st = await (await fetch(`${SERVER_URL}/api/state`)).json();
    if (!st.podium || st.podium.done) return;
    if (st.players.some(p => p.score !== undefined)) stats.pointErrors.push(`puntuaciones en /api/state con el podio en ${st.podium.step}/${st.podium.total}`);
    await admin('POST', '/api/game/podium');
    await new Promise(r => setTimeout(r, 1800));
  }
  stats.pointErrors.push('el podio no terminó');
}
// Tras la partida: resultados de cada jugador y puntuación final
async function checkScores(connectedSockets) {
  const st = await (await fetch(`${SERVER_URL}/api/state`)).json();
  const score = new Map(st.players.map(p => [p.id, p.score]));
  const minSpeed = (b) => Math.max(1, Math.round(b / 2));
  for (const s of connectedSockets) {
    let sum = 0;
    for (const [k, a] of Object.entries(s.answers)) {
      const info = roundInfo[k], res = s.results[k];
      if (!info || info.answer === undefined) continue; // ronda sin revelar (no debería pasar)
      if (!res) { stats.pointErrors.push(`${s.playerName} ${k}: sin resultado`); continue; }
      const correct = a.choice === info.answer;
      if (res.correct !== correct) stats.pointErrors.push(`${s.playerName} ${k}: correct ${res.correct}, esperado ${correct}`);
      if (!correct && res.points !== 0) stats.pointErrors.push(`${s.playerName} ${k}: fallo con ${res.points} puntos`);
      if (correct && !SPEED && res.points !== info.base) stats.pointErrors.push(`${s.playerName} ${k}: ${res.points} puntos, esperado ${info.base}`);
      if (correct && SPEED) {
        if (res.points < minSpeed(info.base) || res.points > info.base) stats.pointErrors.push(`${s.playerName} ${k}: ${res.points} fuera de [${minSpeed(info.base)}, ${info.base}]`);
        stats.awarded.push({ key: k, base: info.base, pts: res.points, sentAt: a.sentAt });
      }
      sum += res.points;
    }
    if (score.get(s.playerId) !== sum) stats.pointErrors.push(`${s.playerName}: puntuación ${score.get(s.playerId)}, esperada ${sum}`);
  }
  if (SPEED) { // en cada ronda, un acierto más tardío nunca vale más que uno anterior
    const byRound = {};
    for (const x of stats.awarded) (byRound[x.key] = byRound[x.key] || []).push(x);
    for (const [k, xs] of Object.entries(byRound)) {
      xs.sort((a, b) => a.sentAt - b.sentAt);
      for (let i = 1; i < xs.length; i++) if (xs[i].pts > xs[i - 1].pts) stats.pointErrors.push(`ronda ${k}: acierto tardío ${xs[i].pts} > anterior ${xs[i - 1].pts}`);
    }
  }
  if (POINTS_TEST) for (const [k, info] of Object.entries(roundInfo)) {
    if (setPoints[k] !== undefined && info.base !== setPoints[k]) stats.pointErrors.push(`ronda ${k} anunciada con ${info.base}, puesta a ${setPoints[k]}`);
  }
}

// El servidor debe rechazar con 400 las selecciones no válidas (sin empezar nada)
async function checkRejections(validId) {
  const cases = [
    ['id inexistente', { mode: 'mixed', questionIds: [validId, 999999999] }],
    ['ids repetidos', { mode: 'mixed', questionIds: [validId, validId] }],
    ['questionIds no es lista', { mode: 'mixed', questionIds: String(validId) }],
    ['questionIds vacía', { mode: 'questions', questionIds: [] }],
    ['questionCount 0', { mode: 'mixed', questionIds: [validId], questionCount: 0 }],
    ['questionCount 1.5', { mode: 'mixed', questionIds: [validId], questionCount: 1.5 }],
    ['questionCount "2"', { mode: 'mixed', questionIds: [validId], questionCount: '2' }],
    ['shuffleQuestions "si"', { mode: 'mixed', questionIds: [validId], shuffleQuestions: 'si' }],
    ['questionIds en modo photos', { mode: 'photos', questionIds: [validId] }],
  ];
  for (const [name, body] of cases) {
    const res = await fetch(SERVER_URL + '/api/game/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Token': adminToken }, body: JSON.stringify(body),
    });
    if (res.status !== 400) stats.seqErrors.push(`rechazo "${name}": HTTP ${res.status} en vez de 400`);
  }
  const st = await admin('GET', '/api/state');
  if (st.session.state !== 'lobby') stats.seqErrors.push('una petición rechazada empezó la partida');
  console.log(`  Rechazos 400 comprobados: ${cases.length}`);
}

// Compara la secuencia jugada con la esperada
function checkSequence() {
  if (!expected) return;
  const qs = stats.played.filter(x => x.type === 'question').map(x => x.questionId);
  if (expected.questionIds) {
    if (qs.join() !== expected.questionIds.join()) stats.seqErrors.push(`preguntas jugadas [${qs}] en vez de [${expected.questionIds}]`);
  } else {
    if (qs.length !== expected.count) stats.seqErrors.push(`${qs.length} preguntas jugadas en vez de ${expected.count}`);
    if (new Set(qs).size !== qs.length) stats.seqErrors.push('pregunta repetida');
    const extra = qs.filter(id => !expected.pool.includes(id));
    if (extra.length) stats.seqErrors.push(`preguntas no elegidas: ${extra}`);
  }
  // Patrón: photos = solo fotos, questions = solo preguntas, mixed = F,P,F,P… y lo que sobre al final
  const nQ = expected.questionIds ? expected.questionIds.length : expected.count;
  const types = [];
  for (let i = 0; i < Math.max(expected.photos, nQ); i++) {
    if (i < expected.photos) types.push('F');
    if (i < nQ) types.push('P');
  }
  const got = stats.played.map(x => x.type === 'question' ? 'P' : 'F').join('');
  if (got !== types.join('')) stats.seqErrors.push(`patrón ${got} en vez de ${types.join('')}`);
}

function avg(arr) {
  if (arr.length === 0) return 0;
  return (arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(1);
}

function p95(arr) {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length * 0.95)];
}

async function run() {
  console.log('='.repeat(50));
  console.log(`Photo Quiz - Test de Carga`);
  console.log(`Servidor: ${SERVER_URL}`);
  console.log(`Jugadores: ${NUM_PLAYERS}`);
  console.log('='.repeat(50));
  console.log('');

  // Fetch authors first
  await fetchAuthors();
  console.log('');

  // Phase 1: Connect all players
  console.log('--- Fase 1: Conectando jugadores ---');
  const connectStart = Date.now();

  const connections = [];
  for (let i = 0; i < NUM_PLAYERS; i++) {
    connections.push(connectPlayer(i));
    // Stagger connections slightly to be realistic
    await new Promise(r => setTimeout(r, 50));
  }

  const connectedSockets = (await Promise.all(connections)).filter(Boolean);
  const connectDuration = Date.now() - connectStart;

  console.log(`  Conectados: ${stats.connected}/${NUM_PLAYERS} en ${connectDuration}ms`);
  console.log(`  Errores de conexión: ${stats.connectErrors}`);
  console.log(`  Tiempo medio de conexión: ${avg(stats.connectTimes)}ms`);
  console.log(`  P95 tiempo de conexión: ${p95(stats.connectTimes)}ms`);
  console.log('');

  // Phase 2: rounds (photo vote or question answer), until the game finishes
  console.log('--- Fase 2: Rondas ---');
  if (DRIVE) await startGame();
  else if (gameState !== 'playing') {
    console.log('  Esperando a que el juego esté en estado "playing"...');
    console.log('  (Inicia el juego desde el panel Admin)');
  }

  const roundStart = Date.now();
  let lastRound = null;
  let idleSince = Date.now();
  while (Date.now() - idleSince < 120000) { // sin rondas nuevas en 2 minutos: fin
    await new Promise(r => setTimeout(r, 300));
    if (gameState === 'finished') break;
    if (gameState !== 'playing' || roundKey() === lastRound) continue;
    lastRound = roundKey();
    idleSince = Date.now();
    stats.roundsPlayed++;
    stats.played.push({ type: current.itemType, questionId: current.question && current.question.id });
    roundInfo[lastRound] = { base: current.roundPoints };
    const type = current.itemType === 'question' ? 'pregunta' : 'foto';
    console.log(`  Ronda ${current.itemIndex + 1}/${current.totalItems} (${type}, ${current.speedMode ? 'hasta ' : ''}${current.roundPoints} pts): respondiendo...`);
    if (POINTS_TEST && stats.roundsPlayed === 1) await editCurrentRoundPoints();
    // Modo rápido: respuestas repartidas por toda la ventana (y algo después) para cubrir 100 % -> 50 %
    const gap = SPEED ? Math.round(SPEED * 1100 / Math.max(1, connectedSockets.length)) : 20;
    for (const socket of connectedSockets) {
      castVote(socket);
      await new Promise(r => setTimeout(r, gap));
    }
    await new Promise(r => setTimeout(r, 1000)); // acks
    await checkPublicAuthors('jugando');
    if (DRIVE) {
      await admin('POST', '/api/game/reveal');
      await new Promise(r => setTimeout(r, 1000)); // results
      await checkPublicAuthors('revelada');
      if (current.itemIndex + 1 >= current.totalItems) { await admin('POST', '/api/game/finish'); await revealPodium(); }
      else await admin('POST', '/api/game/next');
    }
  }
  if (stats.roundsPlayed === 0) console.log('  Timeout esperando juego. Saltando fase de votación.');
  await new Promise(r => setTimeout(r, 1000));
  console.log(`  Rondas jugadas: ${stats.roundsPlayed} en ${Date.now() - roundStart}ms`);
  console.log(`  Latencia media de respuesta (ack): ${avg(stats.voteTimes)}ms, P95: ${p95(stats.voteTimes)}ms`);

  console.log('');

  // Phase 3: Stats
  console.log('--- Resumen ---');
  console.log(`  Conexiones exitosas:  ${stats.connected}/${NUM_PLAYERS}`);
  console.log(`  Errores de conexión:  ${stats.connectErrors}`);
  console.log(`  Desconexiones:        ${stats.disconnects}`);
  console.log(`  Tiempo medio conexión: ${avg(stats.connectTimes)}ms`);
  console.log(`  P95 conexión:          ${p95(stats.connectTimes)}ms`);
  console.log(`  Votos enviados (foto): ${stats.votesSent}`);
  console.log(`  Respuestas (pregunta): ${stats.answersSent}`);
  console.log(`  Confirmadas / fallidas: ${stats.acksOk} / ${stats.acksFailed}`);
  console.log(`  Autores filtrados en /api/state: ${stats.authorLeaks.length ? stats.authorLeaks.join(' | ') : 'ninguno'}`);
  if (DRIVE) {
    await checkScores(connectedSockets);
    for (const [url, body] of restorePoints) await admin('PUT', url, body).catch(e => stats.pointErrors.push('restaurar: ' + e.message));
    if (restorePoints.length) console.log(`  Puntos restaurados en ${restorePoints.length} fotos/preguntas`);
    console.log(`  Puntos y puntuación:   ${stats.pointErrors.length ? 'ERRORES: ' + stats.pointErrors.join(' | ') : 'OK'}`);
    if (SPEED) console.log(`  Aciertos en modo rápido: ${stats.awarded.length}, puntos ${[...new Set(stats.awarded.map(x => x.base + '->' + x.pts))].sort().join(' ')}`);
    checkSequence();
    console.log(`  Secuencia jugada:      ${stats.played.map(x => x.type === 'question' ? 'P' + x.questionId : 'F').join(' ')}`);
    console.log(`  Secuencia esperada:    ${stats.seqErrors.length ? 'ERRORES: ' + stats.seqErrors.join(' | ') : 'OK'}`);
  }
  console.log(`  Resultados recibidos:  ${stats.voteResultsReceived}`);
  console.log('');

  // Cleanup
  console.log('Desconectando jugadores...');
  for (const socket of sockets) {
    if (socket) socket.disconnect();
  }

  console.log('Test completado.');
  process.exit(DRIVE && (stats.pointErrors.length || stats.seqErrors.length || stats.authorLeaks.length || stats.acksFailed) ? 1 : 0);
}

run().catch((err) => {
  console.error('Error fatal:', err);
  process.exit(1);
});
