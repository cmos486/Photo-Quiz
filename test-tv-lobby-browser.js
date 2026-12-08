#!/usr/bin/env node
/**
 * Lobby de la TV con «Cómo se juega», en Chrome real (Playwright), con capturas.
 *
 * Uso (SOLO local, servidor VACÍO; crea y BORRA datos: hace "Borrar datos" al final):
 *   ADMIN_PASSWORD=xxx node test-tv-lobby-browser.js http://localhost:3001 [--shots DIR]
 *
 *  - temáticas Ninguna, Halloween y Navidad, a 1920x1080 y 1366x768, con 21 jugadores: bloque visible (letra ≥ 24 px;
 *    20 px en pantallas bajas), QR visible y de tamaño suficiente (≥ 380 / 270 px, sin solaparse), lista de
 *    jugadores visible, sin scroll; contraste del texto ≥ 7:1
 *  - las 4 primeras líneas son las mismas que las del móvil (misma fuente); reacciones solo si están activadas
 *  - el bloque desaparece al empezar la partida; no existe en móvil ni admin; cero errores de JS
 */
const fs = require('fs');
const path = require('path');
const { chromium, devices } = require('playwright');
const { io } = require('socket.io-client');

const args = process.argv.slice(2);
const BASE = (args.find(a => /^https?:/.test(a)) || 'http://localhost:3001').replace(/\/$/, '');
const SHOTS = args.includes('--shots') ? args[args.indexOf('--shots') + 1] : null;
const PASS = process.env.ADMIN_PASSWORD;
const UA = 'Mozilla/5.0 PhotoQuizTvLobbyTest/1.0';
const failures = [];
const check = (c, m, extra) => { console.log(`  ${c ? '✓' : '✗'} ${m}${!c && extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''}`); if (!c) failures.push(m); return c; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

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
  const theme0 = st0.theme, url0 = st0.session.game_url, fx0 = st0.reactions.enabled;
  await api('POST', '/api/game/url', { url: BASE });
  await api('POST', '/api/admin/fx', { reactions: true });

  const browser = await chromium.launch({ channel: 'chrome' });
  const errors = [];
  async function open(name, url, ctxOpts) {
    const ctx = await browser.newContext({ userAgent: UA, ...ctxOpts });
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(`${name}: ${e.message}`));
    p.on('console', m => { if (m.type() === 'error') errors.push(`${name}: ${m.text()}`); });
    await p.goto(BASE + url);
    return p;
  }
  // 20 players online (sockets, an event-sized list), some with long names, so the list takes real space
  const socks = [];
  const NAMES = ['Lucía Fernández', 'Marco', 'Nora', 'Iván Rodríguez', 'Olga', 'Pau', 'María José', 'Alejandro', 'Carmen', 'Jordi',
    'Beatriz Sánchez', 'Hugo', 'Elena', 'Francisco Javier', 'Irene', 'Raúl', 'Sofía', 'Daniel', 'Laura', 'Pedro'];
  for (const n of NAMES) {
    const s = io(BASE, { transports: ['websocket'], extraHeaders: { 'User-Agent': UA } });
    await new Promise(r => s.on('connect', r));
    s.emit('join', { playerId: 'lobby-' + NAMES.indexOf(n), name: n });
    socks.push(s);
  }
  // Phone: its 4 lines are the TV's first 4 (same source)
  const phone = await open('movil', '/?view=player', { ...devices['Pixel 7'], userAgent: UA });
  await phone.fill('input[placeholder="Tu nombre"]', 'Sara'); await phone.click('button:has-text("Entrar")');
  await phone.waitForSelector('[data-testid=lobby-help]');
  const phoneLines = (await phone.locator('[data-testid=lobby-help] li').allTextContents()).map(t => t.replace(/\s+/g, ' ').trim());

  const tv = await open('tv', '/?view=tv', { viewport: { width: 1920, height: 1080 } });
  await tv.waitForSelector('[data-testid=tv-howto]');
  const tvLines = async () => (await tv.locator('[data-testid=tv-howto] li').allTextContents()).map(t => t.replace(/\s+/g, ' ').trim());

  console.log('\n[Texto]');
  const l = await tvLines();
  check(l.length === 6, 'TV: 6 líneas con las reacciones activadas', l);
  const norm = (t) => t.replace('la pantalla grande', 'esta pantalla').replace('toca aquí', 'toca en tu móvil');
  check(phoneLines.length === 4 && phoneLines.every((t, i) => norm(t) === l[i]), 'las 4 primeras líneas son las del móvil (misma fuente)', { phoneLines, tv: l.slice(0, 4) });
  check(l[0].includes('esta pantalla') && l[1].includes('en tu móvil') && l[3].includes('cuántos puntos') && l[4].includes('reacciones') && l[5].includes('racha'), 'TV: textos propios (esta pantalla, en tu móvil, puntos, reacciones, racha)', l);
  check(l.every(t => /^\S+\s/.test(t)), 'cada línea con su icono a la izquierda');

  for (const theme of ['none', 'halloween', 'navidad']) {
    await api('POST', '/api/admin/theme', { theme });
    for (const [w, h] of [[1920, 1080], [1366, 768]]) {
      await tv.setViewportSize({ width: w, height: h });
      await sleep(600);
      const tag = `${theme} ${w}x${h}`;
      const m = await tv.evaluate(() => {
        const r = (sel) => { const e = document.querySelector(sel); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height, bottom: b.bottom, right: b.right }; };
        const howto = document.querySelector('[data-testid=tv-howto]');
        const cs = howto && getComputedStyle(howto), li = howto && getComputedStyle(howto.querySelector('li'));
        return {
          howto: r('[data-testid=tv-howto]'), qr: r('#qr-canvas'), players: r('[data-testid=tv-players]'), count: r('[data-testid=tv-player-count]'),
          fontPx: li ? parseFloat(li.fontSize) : 0, color: li && li.color, bg: cs && cs.backgroundColor,
          scroll: document.documentElement.scrollHeight > innerHeight || document.documentElement.scrollWidth > innerWidth,
          vh: innerHeight, vw: innerWidth,
        };
      });
      const inside = (b) => b && b.width > 0 && b.y >= 0 && b.bottom <= m.vh && b.x >= 0 && b.right <= m.vw;
      check(inside(m.howto) && m.fontPx >= (h < 800 ? 20 : 24), `${tag}: bloque visible y entero (letra ${m.fontPx}px)`, m);
      check(inside(m.qr) && m.qr.width >= (h < 800 ? 270 : 380) && Math.abs(m.qr.width - m.qr.height) < 2 && !overlap(m.qr, m.howto), `${tag}: QR visible de ${Math.round(m.qr && m.qr.width)} px, cuadrado y sin solaparse`, m.qr);
      check(inside(m.players) && inside(m.count), `${tag}: lista de jugadores visible`, { players: m.players, count: m.count });
      check(!m.scroll, `${tag}: sin scroll`, await tv.evaluate(() => ({ sh: document.documentElement.scrollHeight, sw: document.documentElement.scrollWidth, ih: innerHeight })));
      if (SHOTS) await tv.screenshot({ path: path.join(SHOTS, `tv-lobby-${theme}-${w}x${h}.png`) });
    }
  }
  await tv.setViewportSize({ width: 1366, height: 768 });
  // Contrast: text vs panel background, per theme (WCAG ratio of the computed colours)
  const lum = (c) => { const [r, g, b] = c.match(/[\d.]+/g).slice(0, 3).map(Number).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  for (const theme of ['none', 'halloween', 'navidad']) {
    await api('POST', '/api/admin/theme', { theme }); await sleep(400);
    const c = await tv.evaluate(() => { const h = document.querySelector('[data-testid=tv-howto]'); return { fg: getComputedStyle(h.querySelector('li')).color, bg: getComputedStyle(h).backgroundColor }; });
    const [a, b] = [lum(c.fg), lum(c.bg)].sort((x, y) => y - x);
    const ratio = (a + 0.05) / (b + 0.05);
    check(ratio >= 7, `${theme}: contraste del texto ${ratio.toFixed(1)}:1 (≥ 7)`, c);
  }

  console.log('\n[Reacciones desactivadas]');
  await api('POST', '/api/admin/fx', { reactions: false }); await sleep(500);
  const off = await tvLines();
  check(off.length === 5 && !off.some(t => t.includes('reacciones')) && off[4].includes('racha'), 'sin la línea de reacciones; la racha sigue', off);
  await api('POST', '/api/admin/fx', { reactions: true }); await sleep(500);
  check((await tvLines()).length === 6, 'reactivadas: vuelve la línea');

  console.log('\n[Solo en el lobby de la TV]');
  const adm = await open('admin', '/?view=admin', { viewport: { width: 1200, height: 900 } });
  await sleep(500);
  check((await adm.locator('[data-testid=tv-howto]').count()) === 0 && (await phone.locator('[data-testid=tv-howto]').count()) === 0, 'móvil y admin: no existe');
  const qb = (await api('POST', '/api/admin/batches', { name: 'TEST-LOBBY' })).data;
  const q = (await api('POST', `/api/admin/batches/${qb.id}/questions`, { text: '¿Prueba?', options: ['Sí', 'No'], correctIndex: 0 })).data;
  check((await api('POST', '/api/game/start', { mode: 'questions', questionIds: [q.id] })).status === 200, 'start');
  await tv.waitForSelector('[data-testid=tv-question]');
  check(await tv.waitForSelector('[data-testid=tv-howto]', { state: 'hidden', timeout: 3000 }).then(() => true, () => false), 'al empezar la partida el bloque desaparece');
  await api('POST', '/api/game/reset'); await sleep(600);
  check(await tv.isVisible('[data-testid=tv-howto]'), 'de vuelta al lobby: vuelve');

  check(errors.length === 0, 'cero errores de JS', errors);
  await browser.close();
  socks.forEach(s => s.close());
  await api('DELETE', `/api/admin/batches/${qb.id}`);
  await api('POST', '/api/admin/theme', { theme: theme0 });
  await api('POST', '/api/admin/fx', { reactions: fx0 });
  await api('POST', '/api/game/url', { url: url0 || '' });
  await api('POST', '/api/admin/purge', { includeHistory: false });
  console.log(failures.length ? `\n=== ${failures.length} FALLO(S) ===\n - ${failures.join('\n - ')}` : '\n=== OK ===');
  process.exit(failures.length ? 1 : 0);
})().catch(e => { console.error('Error fatal:', e); process.exit(1); });
