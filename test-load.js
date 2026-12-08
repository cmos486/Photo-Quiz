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
 *   ADMIN_PASSWORD=xxx node test-load.js http://localhost:3001 20 mixed
 */

const { io } = require('socket.io-client');

const SERVER_URL = process.argv[2] || 'http://localhost:3001';
const NUM_PLAYERS = parseInt(process.argv[3]) || 30;
const MODE = process.argv[4] || null;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || null;
const DRIVE = !!(MODE && ADMIN_PASSWORD);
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

    socket.on('vote_result', () => {
      stats.voteResultsReceived++;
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
    socket.timeout(10000).emit('answer', { playerId: socket.playerId, optionIndex, questionId: current.question.id }, done);
    stats.answersSent++;
    return;
  }
  if (authors.length === 0 || !currentPhotoId) return;
  const randomAuthor = authors[Math.floor(Math.random() * authors.length)];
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
  const r = await admin('POST', '/api/game/start', body);
  expected.photos = r.totalPhotos;
  console.log(`  Partida empezada en modo ${r.mode}: ${r.totalItems} rondas (${r.totalPhotos} fotos + ${r.totalQuestions} preguntas)`);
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
    const type = current.itemType === 'question' ? 'pregunta' : 'foto';
    console.log(`  Ronda ${current.itemIndex + 1}/${current.totalItems} (${type}): respondiendo...`);
    for (const socket of connectedSockets) {
      castVote(socket);
      await new Promise(r => setTimeout(r, 20)); // Small delay between votes
    }
    await new Promise(r => setTimeout(r, 1000)); // acks
    await checkPublicAuthors('jugando');
    if (DRIVE) {
      await admin('POST', '/api/game/reveal');
      await new Promise(r => setTimeout(r, 1000)); // results
      await checkPublicAuthors('revelada');
      if (current.itemIndex + 1 >= current.totalItems) await admin('POST', '/api/game/finish');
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
  process.exit(0);
}

run().catch((err) => {
  console.error('Error fatal:', err);
  process.exit(1);
});
