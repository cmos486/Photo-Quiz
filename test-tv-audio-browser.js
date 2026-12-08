#!/usr/bin/env node
/**
 * Aviso «Sonido bloqueado» de la TV y textos del móvil, en Chrome real (Playwright).
 *
 * Uso (SOLO local, servidor VACÍO; crea y BORRA datos: hace "Borrar datos" al final):
 *   ADMIN_PASSWORD=xxx node test-tv-audio-browser.js http://localhost:3001 [--shots DIR]
 *
 *  - TV sin interacción (política de autoplay por defecto de Chrome, forzada con --autoplay-policy=document-user-activation-required): aviso visible arriba, sin tapar la foto
 *  - tras un clic: el aviso desaparece solo; sin errores de JS
 *  - con efectos desactivados y sin música: no hay aviso
 *  - con autoplay permitido (--autoplay-policy=no-user-gesture-required): no hay aviso sin clic
 *  - nunca en el móvil ni en el admin
 */
const fs = require('fs');
const path = require('path');
const { chromium, devices } = require('playwright');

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
  const box = await tv.locator(notice).boundingBox();
  check(box && box.y + box.height < 80 && box.x > 1366 * 0.2 && box.x + box.width < 1366 * 0.8, 'aviso arriba, en la franja libre del centro', box);
  await shot(tv, '01-tv-sonido-bloqueado');

  const adm = await open(browser, 'admin', '/?view=admin', { viewport: { width: 1200, height: 900 } });
  const phone = await open(browser, 'movil', '/?view=player', { ...devices['Pixel 7'], userAgent: UA });
  await sleep(500);
  check((await adm.locator(notice).count()) === 0 && (await phone.locator(notice).count()) === 0, 'móvil y admin: el aviso no existe');

  // During a photo round the notice must not cover the photo
  await api('POST', '/api/game/start', { mode: 'photos' });
  await tv.waitForFunction(() => document.body._x_dataStack[0].gameState === 'playing');
  await sleep(500);
  const img = await tv.locator('img[src*="/photos/"]').first().boundingBox();
  const music = await tv.locator('button:has-text("música")').boundingBox();
  check(img && !overlap(box, img) && !overlap(box, music) && await tv.isVisible(notice), 'jugando: el aviso no tapa la foto ni el botón de música', { box, img, music });
  await shot(tv, '02-tv-foto-con-aviso');

  // and during a question round it must not cover the question
  await api('POST', '/api/game/reset');
  const qb = (await api('POST', '/api/admin/batches', { name: 'TEST-AUDIO' })).data;
  const q = (await api('POST', `/api/admin/batches/${qb.id}/questions`, { text: '¿Pregunta de prueba con un texto bastante largo para ocupar la línea?', options: ['Uno', 'Dos', 'Tres', 'Cuatro'], correctIndex: 0 })).data;
  await api('POST', '/api/game/start', { mode: 'questions', questionIds: [q.id] });
  await tv.waitForSelector('[data-testid=tv-question]');
  await sleep(500);
  const qBoxes = [await tv.locator('[data-testid=tv-question] h2').boundingBox(), await tv.locator('[data-testid=tv-question] [data-testid=points-badge]').boundingBox()];
  check(await tv.isVisible(notice) && qBoxes.every(b => b && !overlap(box, b)), 'pregunta: el aviso no tapa la pregunta ni sus puntos', { box, qBoxes });
  await shot(tv, '02b-tv-pregunta-con-aviso');
  await api('DELETE', `/api/admin/batches/${qb.id}`);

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
