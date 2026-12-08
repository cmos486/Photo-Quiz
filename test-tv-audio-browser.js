#!/usr/bin/env node
/**
 * Aviso «Sonido bloqueado» de la TV y textos del móvil, en Chrome real (Playwright).
 *
 * Uso (SOLO local, servidor VACÍO; crea y BORRA datos: hace "Borrar datos" al final):
 *   ADMIN_PASSWORD=xxx node test-tv-audio-browser.js http://localhost:3001 [--shots DIR]
 *
 *  - TV sin interacción (política de autoplay por defecto de Chrome, forzada con --autoplay-policy=document-user-activation-required): aviso visible
 *    arriba a la derecha sin tapar nada (lobby con QR y jugadores, ronda de foto y de pregunta, votando y revelada)
 *    a 1920x1080 y 1366x768
 *  - tras un clic: el aviso desaparece solo; sin errores de JS
 *  - con efectos desactivados y sin música: no hay aviso
 *  - con autoplay permitido (--autoplay-policy=no-user-gesture-required): no hay aviso sin clic
 *  - nunca en el móvil ni en el admin
 */
const fs = require('fs');
const path = require('path');
const { chromium, devices } = require('playwright');
const { io } = require('socket.io-client');

const args = process.argv.slice(2);
const BASE = (args.find(a => /^https?:/.test(a)) || 'http://localhost:3001').replace(/\/$/, '');
const SHOTS = args.includes('--shots') ? args[args.indexOf('--shots') + 1] : null;
const PASS = process.env.ADMIN_PASSWORD;
const UA = 'Mozilla/5.0 PhotoQuizTvAudioTest/1.0';
const failures = [];
const check = (c, m, extra) => { console.log(`  ${c ? '✓' : '✗'} ${m}${!c && extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''}`); if (!c) failures.push(m); return c; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
// Solid-colour PNG of any size (a full-size photo, to check the notice never covers it)
function png(w, h) {
  const zlib = require('zlib');
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const t = Buffer.from(type); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.alloc(1 + w * 3); for (let i = 0; i < w; i++) row.set([60, 120, 200], 1 + i * 3);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const PNG = png(2400, 900); // very wide: as wide as the TV allows

let token = '';
async function api(method, url, body) {
  const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', 'X-Admin-Token': token, 'User-Agent': UA }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const overlap = (a, b) => a && b && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

(async () => {
  if (!PASS) { console.error('Falta ADMIN_PASSWORD'); process.exit(2); }
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  token = (await api('POST', '/api/admin/login', { password: PASS })).data.token;
  const st0 = (await api('GET', '/api/state')).data;
  if (st0.authors.length || st0.photos.length || st0.players.length || st0.session.state !== 'lobby') {
    console.error('ABORTADO: el servidor debe estar vacío (prueba solo para local)'); process.exit(3);
  }
  const fx0 = st0.sfx;
  await api('POST', '/api/admin/fx', { sfx: true });
  const a = (await api('POST', '/api/authors', { name: 'Ana' })).data;
  await api('POST', '/api/authors', { name: 'Bruno' });
  const fd = new FormData();
  fd.append('photo', new Blob([PNG], { type: 'image/png' }), 'p.png');
  fd.append('author_id', String(a.id));
  await fetch(BASE + '/api/upload', { method: 'POST', headers: { 'X-Admin-Token': token, 'User-Agent': UA }, body: fd });

  const errors = [];
  const shot = async (p, n) => { if (SHOTS) await p.screenshot({ path: path.join(SHOTS, n + '.png') }); };
  async function open(browser, name, url, ctxOpts) {
    const ctx = await browser.newContext({ userAgent: UA, ...ctxOpts });
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(`${name}: ${e.message}`));
    p.on('console', m => { if (m.type() === 'error') errors.push(`${name}: ${m.text()}`); });
    await p.goto(BASE + url);
    return p;
  }
  const notice = '[data-testid=tv-audio-blocked]';

  console.log('\n[TV con autoplay bloqueado]');
  // Chrome's default policy, forced: the Chrome Playwright launches lets audio start without a gesture
  const browser = await chromium.launch({ channel: 'chrome', args: ['--autoplay-policy=document-user-activation-required'] });
  const tv = await open(browser, 'tv', '/?view=tv', { viewport: { width: 1366, height: 768 } });
  await sleep(800);
  check(await tv.isVisible(notice), 'sin interacción: aviso visible');
  check((await tv.textContent(notice)).includes('Sonido bloqueado: haz clic en la pantalla'), 'texto del aviso');
  await shot(tv, '01-tv-sonido-bloqueado');

  const adm = await open(browser, 'admin', '/?view=admin', { viewport: { width: 1200, height: 900 } });
  const phone = await open(browser, 'movil', '/?view=player', { ...devices['Pixel 7'], userAgent: UA });
  await sleep(500);
  check((await adm.locator(notice).count()) === 0 && (await phone.locator(notice).count()) === 0, 'móvil y admin: el aviso no existe');

  // The notice must not cover anything: every visible content element of the TV (text, image, QR, button),
  // in the lobby (with QR, Navidad and 20 players), a photo round and a question round (playing and revealed), at both sizes
  const url0 = (await api('GET', '/api/state')).data.session.game_url;
  await api('POST', '/api/game/url', { url: BASE });
  const socks = [];
  // Worst case: Navidad (widest title, lights on top) and an event-sized player list (the lobby fills the screen)
  const theme0 = (await api('GET', '/api/state')).data.theme;
  await api('POST', '/api/admin/theme', { theme: 'navidad' });
  const NAMES = ['Lucía Fernández', 'Marco', 'Nora', 'Iván Rodríguez', 'Olga', 'Pau', 'María José', 'Alejandro', 'Carmen', 'Jordi',
    'Beatriz Sánchez', 'Hugo', 'Elena', 'Francisco Javier', 'Irene', 'Raúl', 'Sofía', 'Daniel', 'Laura', 'Pedro'];
  for (const n of NAMES) {
    const s = io(BASE, { transports: ['websocket'], extraHeaders: { 'User-Agent': UA } });
    await new Promise(r => s.on('connect', r));
    s.emit('join', { playerId: 'audio-' + socks.length, name: n });
    socks.push(s);
  }
  await tv.reload(); // the TV reads the game URL (QR) on load
  await tv.waitForSelector('[data-testid=tv-howto]');
  const covered = () => tv.evaluate((sel) => {
    const n = document.querySelector(sel);
    if (!n || !n.getClientRects().length) return { visible: false }; // fixed: offsetParent is always null
    const b = n.getBoundingClientRect();
    const hits = [];
    for (const e of document.querySelectorAll('.pq-tv *')) {
      if (n.contains(e) || e.closest('.pq-fx, .pq-reaction') || e === n) continue;
      const cs = getComputedStyle(e);
      if (cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity === 0) continue;
      const leaf = ['IMG', 'CANVAS', 'BUTTON', 'INPUT'].includes(e.tagName) || [...e.childNodes].some(c => c.nodeType === 3 && c.textContent.trim());
      if (!leaf) continue;
      const r = e.getBoundingClientRect();
      if (!r.width || !r.height || r.width * r.height > innerWidth * innerHeight * 0.6) continue;
      if (r.x < b.right && b.x < r.right && r.y < b.bottom && b.y < r.bottom) hits.push(`${e.tagName}:${(e.textContent || e.getAttribute('src') || e.id || '').trim().slice(0, 30)}`);
    }
    return { visible: true, box: { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }, inside: b.x >= 0 && b.right <= innerWidth && b.y >= 0, hits };
  }, notice);
  const qb = (await api('POST', '/api/admin/batches', { name: 'TEST-AUDIO' })).data;
  const q = (await api('POST', `/api/admin/batches/${qb.id}/questions`, { text: '¿Pregunta de prueba con un texto bastante largo para ocupar la línea?', options: ['Uno', 'Dos', 'Tres', 'Cuatro'], correctIndex: 0 })).data;
  const state = () => tv.evaluate(() => document.body._x_dataStack[0].gameState);
  for (const [w, h] of [[1920, 1080], [1366, 768]]) {
    await tv.setViewportSize({ width: w, height: h });
    const at = async (tag) => {
      await sleep(600);
      const c = await covered();
      check(c.visible && c.inside && c.hits.length === 0, `${w}x${h} ${tag}: aviso visible sin tapar nada`, c);
      await shot(tv, `02-tv-aviso-${w}x${h}-${tag.replace(/[^a-z]+/gi, '-')}`);
    };
    await at('lobby');
    await api('POST', '/api/game/start', { mode: 'photos' });
    await tv.waitForFunction(() => document.body._x_dataStack[0].gameState === 'playing');
    await at('foto votando');
    await api('POST', '/api/game/reveal');
    await tv.waitForFunction(() => document.body._x_dataStack[0].gameState !== 'playing');
    await at(`foto revelada (${await state()})`);
    await api('POST', '/api/game/reset');
    await api('POST', '/api/game/start', { mode: 'questions', questionIds: [q.id] });
    await tv.waitForSelector('[data-testid=tv-question]');
    await at('pregunta respondiendo');
    await api('POST', '/api/game/reveal');
    await tv.waitForFunction(() => document.body._x_dataStack[0].gameState !== 'playing');
    await at(`pregunta revelada (${await state()})`);
    await api('POST', '/api/game/reset');
    await tv.waitForFunction(() => document.body._x_dataStack[0].gameState === 'lobby');
  }
  await api('DELETE', `/api/admin/batches/${qb.id}`);
  socks.forEach(s => s.close());
  await api('POST', '/api/game/url', { url: url0 || '' });
  await api('POST', '/api/admin/theme', { theme: theme0 });
  await tv.setViewportSize({ width: 1366, height: 768 });
  await api('POST', '/api/game/start', { mode: 'photos' });
  await tv.waitForFunction(() => document.body._x_dataStack[0].gameState === 'playing');

  await tv.mouse.click(683, 300);
  await tv.waitForFunction(() => PQSfx.ready(), null, { timeout: 4000 }).catch(() => {}); // resume() is async
  await sleep(400); // the notice is re-checked every 250 ms
  check(!(await tv.isVisible(notice)), 'tras un clic: el aviso desaparece');
  check(await tv.evaluate(() => PQSfx.ready()), 'tras un clic: AudioContext en marcha');
  await shot(tv, '03-tv-desbloqueado');
  await api('POST', '/api/game/reset');

  console.log('\n[Efectos desactivados y sin música]');
  await api('POST', '/api/admin/fx', { sfx: false });
  const tv2 = await open(browser, 'tv-sin-sfx', '/?view=tv', { viewport: { width: 1366, height: 768 } });
  await sleep(800);
  const hasMusic = await tv2.evaluate(() => !!document.body._x_dataStack[0].musicUrl);
  if (hasMusic) console.log('  (hay música en el servidor: el aviso debe salir aunque los efectos estén desactivados)');
  check((await tv2.isVisible(notice)) === hasMusic, hasMusic ? 'efectos desactivados con música: aviso visible' : 'efectos desactivados y sin música: sin aviso');
  await api('POST', '/api/admin/fx', { sfx: true });
  await sleep(500);
  check(await tv2.isVisible(notice), 'al activar los efectos en caliente: aparece el aviso');
  await browser.close();

  console.log('\n[TV con autoplay permitido]');
  const browser2 = await chromium.launch({ channel: 'chrome', args: ['--autoplay-policy=no-user-gesture-required'] });
  const tv3 = await open(browser2, 'tv-autoplay', '/?view=tv', { viewport: { width: 1366, height: 768 } });
  await sleep(800);
  check(!(await tv3.isVisible(notice)) && await tv3.evaluate(() => PQSfx.ready()), 'sin clic: audio en marcha y sin aviso');
  await browser2.close();

  check(errors.length === 0, 'cero errores de JS', errors);
  await api('POST', '/api/admin/fx', { sfx: fx0.enabled, sfxVolume: fx0.volume });
  await api('POST', '/api/admin/purge', { includeHistory: false });
  console.log(failures.length ? `\n=== ${failures.length} FALLO(S) ===\n - ${failures.join('\n - ')}` : '\n=== OK ===');
  process.exit(failures.length ? 1 : 0);
})().catch(e => { console.error('Error fatal:', e); process.exit(1); });
