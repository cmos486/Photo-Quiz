#!/usr/bin/env node
/**
 * Música y efectos de la TV con un solo gesto, en Chromium (Chrome) y Firefox (Playwright).
 *
 * Uso (SOLO local; necesita una pista en audio/ del servidor, p. ej. audio/ambient.mp3; no crea datos de juego):
 *   ADMIN_PASSWORD=xxx node test-tv-music-browser.js http://localhost:3001 [--shots DIR] [--no-firefox]
 *
 * Con la reproducción automática bloqueada (Chrome: --autoplay-policy=document-user-activation-required, la
 * política normal; Firefox: media.autoplay.default = 5 y block-webaudio, como una TV recién instalada):
 *  - sin interacción: aviso «Sonido bloqueado» visible, música parada, efectos bloqueados
 *  - un clic en la pantalla (no en el botón): música sonando, efectos desbloqueados, aviso oculto
 *  - silenciar con el botón y recargar: sigue silenciada; el clic solo desbloquea los efectos; sin aviso
 * Con la reproducción automática permitida: música y efectos suenan al cargar sin clic.
 * Cero errores de JS.
 */
const fs = require('fs');
const path = require('path');
const { chromium, firefox } = require('playwright');

const args = process.argv.slice(2);
const BASE = (args.find(a => /^https?:/.test(a)) || 'http://localhost:3001').replace(/\/$/, '');
const SHOTS = args.includes('--shots') ? args[args.indexOf('--shots') + 1] : null;
const PASS = process.env.ADMIN_PASSWORD;
const UA = 'Mozilla/5.0 PhotoQuizTvMusicTest/1.0';
const failures = [];
const check = (c, m, extra) => { console.log(`  ${c ? '✓' : '✗'} ${m}${!c && extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''}`); if (!c) failures.push(m); return c; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const notice = '[data-testid=tv-audio-blocked]';

let token = '';
async function api(method, url, body) {
  const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', 'X-Admin-Token': token, 'User-Agent': UA }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

// Audio state of the TV page: music element, effects, notice, button
const audio = (p) => p.evaluate(async () => {
  const a = document.querySelector('audio');
  const t0 = a.currentTime; await new Promise(r => setTimeout(r, 400));
  const d = document.body._x_dataStack[0];
  return { paused: a.paused, advancing: a.currentTime > t0, sfx: PQSfx.ready(), notice: d.audioBlocked, muted: d.musicMuted,
    button: document.querySelector('[data-testid=music-toggle]').textContent.trim() };
});

async function run(name, launcher, blockedOpts, allowedOpts) {
  console.log(`\n[${name}: reproducción automática bloqueada]`);
  const errors = [];
  const shot = async (p, n) => { if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `${name}-${n}.png`) }); };
  const watch = (p, tag) => { p.on('pageerror', e => errors.push(`${tag}: ${e.message}`)); p.on('console', m => { if (m.type() === 'error') errors.push(`${tag}: ${m.text()}`); }); };
  let browser = await launcher.launch(blockedOpts);
  const ctx = await browser.newContext({ userAgent: UA, viewport: { width: 1366, height: 768 } });
  let tv = await ctx.newPage(); watch(tv, name);
  await tv.goto(BASE + '/?view=tv');
  await tv.waitForFunction(() => !!document.body._x_dataStack[0].musicUrl);
  await sleep(1500);
  let s = await audio(tv);
  check(await tv.isVisible(notice) && s.paused && !s.sfx, 'sin interacción: aviso visible, música parada y efectos bloqueados', s);
  check(s.button.includes('Silenciar'), 'música activada por defecto (el botón ofrece silenciar)', s.button);
  await shot(tv, '1-sin-interaccion');

  await tv.mouse.click(683, 500); // the screen, not the button
  await tv.waitForFunction(() => { const a = document.querySelector('audio'); return !a.paused && PQSfx.ready(); }, null, { timeout: 5000 }).catch(() => {});
  await sleep(600);
  s = await audio(tv);
  check(!s.paused && s.advancing && s.sfx, 'un clic en la pantalla: música sonando y efectos desbloqueados, sin pulsar el botón', s);
  check(!(await tv.isVisible(notice)), 'un clic: aviso oculto');
  await shot(tv, '2-tras-un-clic');

  await tv.click('[data-testid=music-toggle]'); await sleep(500);
  s = await audio(tv);
  check(s.paused && s.muted && s.button.includes('Activar') && !(await tv.isVisible(notice)), 'botón: música silenciada (sin aviso: los efectos suenan)', s);
  check(await tv.evaluate(() => localStorage.getItem('pq_musicMuted')) === '1', 'silencio recordado en este navegador');
  await tv.reload();
  await tv.waitForFunction(() => !!document.body._x_dataStack[0].musicUrl);
  await sleep(1500);
  s = await audio(tv);
  check(s.muted && s.paused && s.button.includes('Activar') && await tv.isVisible(notice) && !s.sfx, 'recarga: sigue silenciada; aviso por los efectos', s);
  await tv.mouse.click(683, 500);
  await tv.waitForFunction(() => PQSfx.ready(), null, { timeout: 5000 }).catch(() => {});
  await sleep(600);
  s = await audio(tv);
  check(s.sfx && s.paused && !(await tv.isVisible(notice)), 'silenciada: el clic solo desbloquea los efectos; aviso oculto', s);
  await tv.click('[data-testid=music-toggle]'); await sleep(800);
  s = await audio(tv);
  check(!s.paused && !s.muted && s.button.includes('Silenciar'), 'botón otra vez: la música vuelve', s);
  await browser.close();

  console.log(`\n[${name}: reproducción automática permitida]`);
  browser = await launcher.launch(allowedOpts);
  tv = await (await browser.newContext({ userAgent: UA, viewport: { width: 1366, height: 768 } })).newPage(); watch(tv, name + '-autoplay');
  await tv.goto(BASE + '/?view=tv');
  await tv.waitForFunction(() => { const a = document.querySelector('audio'); return !a.paused && PQSfx.ready(); }, null, { timeout: 6000 }).catch(() => {});
  await sleep(600);
  s = await audio(tv);
  check(!s.paused && s.advancing && s.sfx && !(await tv.isVisible(notice)), 'al cargar, sin clic: música y efectos suenan, sin aviso', s);
  await shot(tv, '3-autoplay');
  await browser.close();
  check(errors.length === 0, `${name}: cero errores de JS`, errors);
}

(async () => {
  if (!PASS) { console.error('Falta ADMIN_PASSWORD'); process.exit(2); }
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  token = (await api('POST', '/api/admin/login', { password: PASS })).data.token;
  const st = (await api('GET', '/api/state')).data;
  if (!st.musicUrl) { console.error('ABORTADO: el servidor no tiene pista de música para la temática (audio/ambient.mp3)'); process.exit(3); }
  if (!st.sfx.enabled) { console.error('ABORTADO: los efectos deben estar activados en Ajustes'); process.exit(3); }
  await run('chrome', chromium,
    { channel: 'chrome', args: ['--autoplay-policy=document-user-activation-required'] },
    { channel: 'chrome', args: ['--autoplay-policy=no-user-gesture-required'] });
  if (!args.includes('--no-firefox')) {
    let ok = true;
    try { await (await firefox.launch()).close(); } catch { ok = false; console.log('\n(Firefox de Playwright no disponible: se omite; `npx playwright install firefox`)'); }
    if (ok) await run('firefox', firefox,
      { firefoxUserPrefs: { 'media.autoplay.default': 5, 'media.autoplay.blocking_policy': 0, 'media.autoplay.block-webaudio': true } },
      { firefoxUserPrefs: { 'media.autoplay.default': 0, 'media.autoplay.block-webaudio': false } });
  }
  console.log(failures.length ? `\n=== ${failures.length} FALLO(S) ===\n - ${failures.join('\n - ')}` : '\n=== OK ===');
  process.exit(failures.length ? 1 : 0);
})().catch(e => { console.error('Error fatal:', e); process.exit(1); });
