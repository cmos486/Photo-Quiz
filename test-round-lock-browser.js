#!/usr/bin/env node
/**
 * Bloqueo de 1,5 s de los botones de respuesta al empezar cada ronda (Chrome, Playwright, Pixel 7 táctil).
 * Problema real: los jugadores pulsaban reacciones, el admin pasaba de ronda y el toque caía en un botón de
 * respuesta, contestando sin querer.
 *
 * Uso (SOLO local, servidor VACÍO; crea datos y hace «Borrar datos» al final, lote TEST-LOCK):
 *   ADMIN_PASSWORD=xxx node test-round-lock-browser.js http://localhost:3001 [--shots DIR]
 *
 * Partida mixta (fotos y una pregunta). En cada paso de ronda:
 *  - justo al pasar, un toque en la posición de la barra de reacciones y otro sobre un botón de respuesta no
 *    registran nada (botones deshabilitados y atenuados)
 *  - pasados 1,5 s se puede responder
 *  - recargar a mitad de ronda pasados 1,5 s: botones activos al momento; recargar justo al empezar: bloqueados
 *    hasta cumplirse 1,5 s desde el inicio de la ronda (no 1,5 s desde la recarga)
 *  - cero errores de JS
 */
const fs = require('fs');
const path = require('path');
const { chromium, devices } = require('playwright');

const args = process.argv.slice(2);
const BASE = (args.find(a => /^https?:/.test(a)) || 'http://localhost:3001').replace(/\/$/, '');
const SHOTS = args.includes('--shots') ? args[args.indexOf('--shots') + 1] : null;
const PASS = process.env.ADMIN_PASSWORD;
const UA = 'Mozilla/5.0 PhotoQuizRoundLockTest/1.0';
const LOCK_MS = 1500;
const failures = [];
const check = (c, m, extra) => { console.log(`  ${c ? '✓' : '✗'} ${m}${!c && extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''}`); if (!c) failures.push(m); return c; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

let token = '';
async function api(method, url, body) {
  const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', 'X-Admin-Token': token, 'User-Agent': UA }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const state = async () => (await api('GET', '/api/state')).data;

(async () => {
  if (!PASS) { console.error('Falta ADMIN_PASSWORD'); process.exit(2); }
  if (/photo-quiz\.cmos486\.es/.test(BASE)) { console.error('ABORTADO: solo contra instancias locales'); process.exit(2); }
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  token = (await api('POST', '/api/admin/login', { password: PASS })).data.token;
  const st0 = await state();
  if (st0.authors.length || st0.photos.length || st0.players.length || st0.session.state !== 'lobby') {
    console.error('ABORTADO: el servidor debe estar vacío (prueba solo para local)'); process.exit(3);
  }
  // Many authors: the vote list reaches the bottom of the phone, under where the reaction bar was
  for (const n of ['Ana', 'Bruno', 'Carla', 'Dani', 'Eva', 'Fede', 'Gala', 'Hugo', 'Inés', 'Jon', 'Kai', 'Leo', 'Mar', 'Noa']) {
    const a = (await api('POST', '/api/authors', { name: n })).data;
    const fd = new FormData();
    fd.append('photo', new Blob([PNG], { type: 'image/png' }), 'p.png');
    fd.append('author_id', String(a.id));
    await fetch(BASE + '/api/upload', { method: 'POST', headers: { 'X-Admin-Token': token, 'User-Agent': UA }, body: fd });
  }
  const batch = (await api('POST', '/api/admin/batches', { name: 'TEST-LOCK' })).data;
  const q = (await api('POST', `/api/admin/batches/${batch.id}/questions`, { text: 'Pregunta de prueba', options: ['Uno', 'Dos', 'Tres', 'Cuatro'], correctIndex: 1 })).data;
  await api('POST', '/api/admin/fx', { reactions: true, sfx: true, sfxVolume: 60 });

  const browser = await chromium.launch({ channel: 'chrome' });
  const errors = [];
  const ctx = await browser.newContext({ ...devices['Pixel 7'], userAgent: UA });
  const p = await ctx.newPage();
  p.on('pageerror', e => errors.push(e.message));
  p.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await p.goto(BASE + '/?view=player');
  await p.fill('input[placeholder="Tu nombre"]', 'Lucía');
  await p.click('button:has-text("Entrar")');
  await p.waitForSelector('[data-testid=lobby-help]');
  const shot = async (n) => { if (SHOTS) await p.screenshot({ path: path.join(SHOTS, n + '.png') }); };

  const start = await api('POST', '/api/game/start', { mode: 'mixed', questionIds: [q.id], shuffleQuestions: false });
  check(start.status === 200, 'partida mixta empezada', start.data);
  // Up to 6 rounds are enough (the question is among them: mixed order is photos + question interleaved)
  const total = Math.min(6, (await state()).totalItems || (await state()).totalPhotos);
  const myVotes = async () => {
    const s = await state();
    return s.totalVoters || 0;
  };
  const grid = '[data-testid=vote-grid], [data-testid=answer-grid]';
  const gridInfo = () => p.evaluate(() => {
    const g = [...document.querySelectorAll('[data-testid=vote-grid], [data-testid=answer-grid]')].find(e => e.offsetParent);
    if (!g) return null;
    const b = g.querySelector('button').getBoundingClientRect();
    return { locked: g.classList.contains('is-locked'), disabled: [...g.querySelectorAll('button')].every(x => x.disabled),
      opacity: +getComputedStyle(g).opacity, btn: { x: b.left + b.width / 2, y: b.top + b.height / 2 } };
  });
  // What would be under a point if nothing were locked (is the tap position over an answer button?)
  const overButton = (x, y) => p.evaluate(({ x, y }) => {
    const g = [...document.querySelectorAll('[data-testid=vote-grid], [data-testid=answer-grid]')].find(e => e.offsetParent);
    return !!g && [...g.querySelectorAll('button')].some(b => { const r = b.getBoundingClientRect(); return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom; });
  }, { x, y });

  let tapped = false; // this round was entered with the taps right after it started
  for (let r = 0; r < total; r++) {
    await p.waitForFunction(() => document.body._x_dataStack[0].gameState === 'playing');
    const s = await state();
    const type = s.itemType === 'question' ? 'pregunta' : 'foto';
    console.log(`\n[Ronda ${r + 1} (${type})]`);
    if (tapped) {
      // Tapped right after the round started (the reaction bar was just there)
      const g = await gridInfo();
      check(g && g.locked && g.disabled && g.opacity < 0.6, 'al empezar: botones deshabilitados y atenuados', g);
      check(await myVotes() === 0, 'los toques en la barra de reacciones y sobre un botón no registran respuesta');
      await shot(`ronda-${r + 1}-bloqueada`);
    }
    // After the lock the player can answer
    await sleep(LOCK_MS + 500); // lock + fade-in transition
    const g2 = await gridInfo();
    check(g2 && !g2.locked && !g2.disabled && g2.opacity > 0.95, 'pasados 1,5 s: botones activos', g2);
    if (r === 0) {
      // Reload in the middle of the round (well past 1.5 s): active at once
      await p.reload();
      await p.waitForSelector(grid, { state: 'visible' });
      const g3 = await gridInfo();
      check(g3 && !g3.locked && !g3.disabled, 'recarga a mitad de ronda (> 1,5 s): botones activos al momento', g3);
    }
    await shot(`ronda-${r + 1}-activa`);
    await p.touchscreen.tap(g2.btn.x, g2.btn.y);
    await p.waitForFunction(() => document.body._x_dataStack[0].hasVotedCurrent, null, { timeout: 4000 }).catch(() => {});
    check(await myVotes() === 1, 'tras 1,5 s el toque sí registra la respuesta');

    await api('POST', '/api/game/reveal');
    await p.waitForSelector('[data-testid=reaction-bar]', { state: 'visible' });
    if (r === total - 1) break;
    const bar = await p.locator('[data-testid=reaction-bar] button').nth(2).boundingBox();
    const barPt = { x: bar.x + bar.width / 2, y: bar.y + bar.height / 2 };
    await sleep(900); // double-click guard of the round buttons
    if (r === 1) {
      // Reload right as the round starts: locked until 1.5 s after the round start (not after the reload)
      await api('POST', '/api/game/next');
      const t0 = Date.now();
      await p.reload();
      await p.waitForSelector(grid, { state: 'visible' });
      const g4 = await gridInfo();
      check(g4 && g4.locked && g4.disabled, `recarga justo al empezar (${Date.now() - t0} ms): botones bloqueados`, g4);
      await p.waitForFunction(() => !document.body._x_dataStack[0].inputLocked, null, { timeout: 3000 }).catch(() => {});
      const unlockedAfter = Date.now() - t0;
      check(unlockedAfter >= LOCK_MS - 200 && unlockedAfter < LOCK_MS + 600, `se desbloquea a los ~1,5 s del inicio de la ronda (${unlockedAfter} ms)`);
      tapped = false;
      continue;
    }
    // Next round, and the tap lands where the reaction bar was, plus one on an answer button
    const t0 = Date.now();
    await api('POST', '/api/game/next');
    await p.waitForFunction(() => document.body._x_dataStack[0].gameState === 'playing');
    await p.touchscreen.tap(barPt.x, barPt.y);
    const g = await gridInfo();
    const under = await overButton(barPt.x, barPt.y);
    tapped = true;
    await p.touchscreen.tap(g.btn.x, g.btn.y);
    const nextType = (await state()).itemType;
    if (nextType === 'question') console.log(`  (pregunta: 4 opciones, bajo la barra ${under ? 'hay' : 'no hay'} botón; toques a los ${Date.now() - t0} ms)`);
    else check(under, `la posición tocada de la barra de reacciones queda sobre un botón de voto (toques a los ${Date.now() - t0} ms)`);
    await sleep(300);
  }
  check(errors.length === 0, 'cero errores de JS', errors);
  await browser.close();
  await api('POST', '/api/game/reset');
  await api('DELETE', `/api/admin/batches/${batch.id}`);
  await api('POST', '/api/admin/purge', { includeHistory: false });
  console.log(failures.length ? `\n=== ${failures.length} FALLO(S) ===\n - ${failures.join('\n - ')}` : '\n=== OK ===');
  process.exit(failures.length ? 1 : 0);
})().catch(e => { console.error('Error fatal:', e); process.exit(1); });
