#!/usr/bin/env node
/**
 * Textos del móvil en Chrome real (Playwright): portada, lobby y partida en cada modo.
 *
 * Uso (SOLO local, servidor VACÍO; crea y BORRA datos: hace "Borrar datos" al final):
 *   ADMIN_PASSWORD=xxx node test-player-texts-browser.js http://localhost:3001 [--shots DIR]
 *
 *  - portada y lobby: texto genérico (foto o pregunta), sin depender del modo, también tras jugar a preguntas
 *  - partida de fotos, de preguntas y mixta: cada ronda con su texto («¿Quién hizo esta foto?», la pregunta)
 *    y su estado («Votando» / «Respondiendo»)
 *  - cero errores de JS
 */
const fs = require('fs');
const path = require('path');
const { chromium, devices } = require('playwright');

const args = process.argv.slice(2);
const BASE = (args.find(a => /^https?:/.test(a)) || 'http://localhost:3001').replace(/\/$/, '');
const SHOTS = args.includes('--shots') ? args[args.indexOf('--shots') + 1] : null;
const PASS = process.env.ADMIN_PASSWORD;
const UA = 'Mozilla/5.0 PhotoQuizPlayerTextsTest/1.0';
const failures = [];
const check = (c, m, extra) => { console.log(`  ${c ? '✓' : '✗'} ${m}${!c && extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''}`); if (!c) failures.push(m); return c; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

let token = '';
async function api(method, url, body) {
  const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', 'X-Admin-Token': token, 'User-Agent': UA }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

(async () => {
  if (!PASS) { console.error('Falta ADMIN_PASSWORD'); process.exit(2); }
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  token = (await api('POST', '/api/admin/login', { password: PASS })).data.token;
  const st0 = (await api('GET', '/api/state')).data;
  if (st0.authors.length || st0.photos.length || st0.players.length || st0.session.state !== 'lobby') {
    console.error('ABORTADO: el servidor debe estar vacío (prueba solo para local)'); process.exit(3);
  }
  for (const n of ['Ana', 'Bruno']) {
    const a = (await api('POST', '/api/authors', { name: n })).data;
    const fd = new FormData();
    fd.append('photo', new Blob([PNG], { type: 'image/png' }), 'p.png');
    fd.append('author_id', String(a.id));
    await fetch(BASE + '/api/upload', { method: 'POST', headers: { 'X-Admin-Token': token, 'User-Agent': UA }, body: fd });
  }
  const qb = (await api('POST', '/api/admin/batches', { name: 'TEST-TEXTOS' })).data;
  const qIds = [];
  for (const t of ['¿Primera pregunta?', '¿Segunda pregunta?']) qIds.push((await api('POST', `/api/admin/batches/${qb.id}/questions`, { text: t, options: ['Sí', 'No'], correctIndex: 0 })).data.id);

  const browser = await chromium.launch({ channel: 'chrome' });
  const errors = [];
  const shot = async (p, n) => { if (SHOTS) await p.screenshot({ path: path.join(SHOTS, n + '.png') }); };
  const ctx = await browser.newContext({ ...devices['Pixel 7'], userAgent: UA });
  const p = await ctx.newPage();
  p.on('pageerror', e => errors.push(e.message));
  p.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

  console.log('\n[Portada y lobby]');
  await p.goto(BASE + '/');
  const home = await p.textContent('body');
  check(home.includes('Fotos y preguntas') && !home.includes('Adivina quién hizo cada foto'), 'portada: texto genérico');
  await p.click('button:has-text("Jugar")');
  await p.fill('input[placeholder="Tu nombre"]', 'Lucía');
  await p.click('button:has-text("Entrar")');
  await p.waitForSelector('[data-testid=lobby-help]');
  const lobbyOk = async (tag) => {
    const t = await p.textContent('[data-testid=lobby-help]');
    check(t.includes('una foto o una pregunta') && t.includes('Si es una foto') && t.includes('Si es una pregunta') && t.includes('cuántos puntos vale'), `lobby (${tag}): cubre fotos y preguntas`, t.replace(/\s+/g, ' '));
    check(!/Mira la (foto|pregunta)/.test(t), `lobby (${tag}): sin el texto antiguo de un solo tipo`);
  };
  await lobbyOk('inicial');
  await shot(p, '01-movil-lobby');
  const chip = () => p.locator('.pq-chip').first().textContent();

  const play = async (mode, body, expected) => {
    console.log(`\n[Modo ${mode}]`);
    check((await api('POST', '/api/game/start', { mode, ...body })).status === 200, `start ${mode}`);
    for (let i = 0; i < expected.length; i++) {
      await p.waitForFunction((i) => { const d = document.body._x_dataStack[0]; return d.gameState === 'playing' && d.currentPhotoIndex === i; }, i);
      await sleep(300);
      const e = expected[i];
      if (e === 'photo') {
        const t = await p.textContent('body');
        check(t.includes('¿Quién hizo esta foto?') && (await chip()).includes('Votando'), `${mode} ronda ${i + 1} (foto): «¿Quién hizo esta foto?» y «Votando»`);
        check(t.includes(mode === 'photos' ? `Foto ${i + 1} de` : `Ronda ${i + 1} de`), `${mode} ronda ${i + 1}: contador «${mode === 'photos' ? 'Foto' : 'Ronda'}»`);
      } else {
        const t = await p.textContent('[data-testid=player-question]');
        check(/¿(Primera|Segunda) pregunta\?/.test(t) && (await chip()).includes('Respondiendo'), `${mode} ronda ${i + 1} (pregunta): la pregunta y «Respondiendo»`);
        check(!(await p.isVisible('text=¿Quién hizo esta foto?')), `${mode} ronda ${i + 1}: sin texto de foto visible`);
      }
      await shot(p, `02-${mode}-${i + 1}`);
      await api('POST', '/api/game/reveal');
      await sleep(300);
      if (i < expected.length - 1) await api('POST', '/api/game/next');
    }
    await api('POST', '/api/game/reset');
    await p.waitForSelector('[data-testid=lobby-help]', { state: 'visible' });
    await lobbyOk(`tras ${mode}`);
  };
  await play('photos', {}, ['photo', 'photo']);
  await play('questions', { questionIds: qIds, shuffleQuestions: false }, ['question', 'question']);
  await play('mixed', { questionIds: qIds, shuffleQuestions: false }, ['photo', 'question', 'photo', 'question']);

  check(errors.length === 0, 'cero errores de JS', errors);
  await browser.close();
  await api('DELETE', `/api/admin/batches/${qb.id}`);
  await api('POST', '/api/admin/purge', { includeHistory: false });
  console.log(failures.length ? `\n=== ${failures.length} FALLO(S) ===\n - ${failures.join('\n - ')}` : '\n=== OK ===');
  process.exit(failures.length ? 1 : 0);
})().catch(e => { console.error('Error fatal:', e); process.exit(1); });
