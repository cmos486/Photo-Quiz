#!/usr/bin/env node
/**
 * Podio, sonido, reacciones, racha, resumen y galería en Chrome real (Playwright), con capturas.
 * TV (escritorio), panel admin conducido por su propia interfaz y dos móviles (Pixel 7) que juegan
 * pulsando los botones; dos jugadores más por socket para forzar un empate en el 2º.
 *
 * Uso (SOLO local, servidor VACÍO; crea y BORRA datos: hace "Borrar datos" al final):
 *   ADMIN_PASSWORD=xxx node test-fun-browser.js http://localhost:3001 [--shots DIR] [--headed]
 *
 *  - podio paso a paso en TV, admin y móvil (capturas de cada paso), doble clic = un solo paso,
 *    «Has quedado Nº» en el móvil al salir su escalón, confeti y ranking completo al final
 *  - barra de reacciones solo al revelar / en el podio (nunca votando) y emojis en la TV; texto «Envía una
 *    reacción a la pantalla», emojis fijos + los de la temática (cambio en caliente), sin scroll horizontal
 *  - racha «🔥 N» en la TV y en el móvil, animación al llegar a 3
 *  - resumen post-partida en el móvil
 *  - galería con token válido e inválido
 *  - interruptores de Reacciones y Efectos de sonido (y volumen) aplicados en caliente
 *  - Web Audio: la TV crea nodos sin errores; los móviles nunca crean audio
 *  - cero errores de JS en todas las páginas
 */
const fs = require('fs');
const path = require('path');
const { chromium, devices } = require('playwright');
const { io } = require('socket.io-client');

const args = process.argv.slice(2);
const BASE = (args.find(a => /^https?:/.test(a)) || 'http://localhost:3001').replace(/\/$/, '');
const SHOTS = args.includes('--shots') ? args[args.indexOf('--shots') + 1] : path.join(__dirname, 'shots-fun');
const PASS = process.env.ADMIN_PASSWORD;
const UA = 'Mozilla/5.0 PhotoQuizFunBrowserTest/1.0';
const failures = [];
const check = (c, m, extra) => { console.log(`  ${c ? '✓' : '✗'} ${m}${!c && extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''}`); if (!c) failures.push(m); return c; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

let token = '';
async function api(method, url, body) {
  const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', 'X-Admin-Token': token, 'User-Agent': UA }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const adminState = async () => (await api('GET', '/api/state')).data;

(async () => {
  if (!PASS) { console.error('Falta ADMIN_PASSWORD'); process.exit(2); }
  fs.mkdirSync(SHOTS, { recursive: true });
  token = (await api('POST', '/api/admin/login', { password: PASS })).data.token;
  // Ties by points share a step here: speed tie-break off (test-tiebreak.js covers it); restored at the end
  const tiebreak0 = (await api('GET', '/api/state')).data.tiebreak !== false;
  await api('POST', '/api/admin/tiebreak', { enabled: false });
  const st0 = await adminState();
  if (st0.authors.length || st0.photos.length || st0.players.length || st0.session.state !== 'lobby') {
    console.error('ABORTADO: el servidor debe estar vacío (prueba solo para local)'); process.exit(3);
  }
  for (const n of ['Ana', 'Bruno', 'Carla']) {
    const a = (await api('POST', '/api/authors', { name: n })).data;
    const fd = new FormData();
    fd.append('photo', new Blob([PNG], { type: 'image/png' }), 'p.png');
    fd.append('author_id', String(a.id));
    await fetch(BASE + '/api/upload', { method: 'POST', headers: { 'X-Admin-Token': token, 'User-Agent': UA }, body: fd });
  }
  await api('POST', '/api/admin/fx', { reactions: true, sfx: true, sfxVolume: 60 });

  const browser = await chromium.launch({ channel: 'chrome', headless: !args.includes('--headed') });
  const errors = [];
  async function page(name, url, ctxOpts) {
    const ctx = await browser.newContext({ userAgent: UA, ...ctxOpts });
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(`${name}: ${e.message}`));
    p.on('console', m => {
      // The unavailable gallery is answered with a 404 on purpose: Chrome logs the page's own status
      if (m.type() === 'error' && !(name === 'galeria-mala' && /status of 404/.test(m.text()))) errors.push(`${name}: ${m.text()}`);
    });
    await p.goto(BASE + url);
    return p;
  }
  const shot = (p, n) => p.screenshot({ path: path.join(SHOTS, n + '.png') });
  const phone = { ...devices['Pixel 7'], userAgent: UA };

  const tv = await page('tv', '/?view=tv', { viewport: { width: 1366, height: 768 } });
  const adm = await page('admin', '/?view=admin', { viewport: { width: 1200, height: 900 } });
  await adm.fill('input[type=password]', PASS);
  await adm.click('button:has-text("Entrar")');
  await adm.waitForSelector('text=Control del Juego');
  const join = async (name) => {
    const p = await page(name, '/?view=player', phone);
    await p.fill('input[placeholder="Tu nombre"]', name);
    await p.click('button:has-text("Entrar")');
    await p.waitForSelector('[data-testid=lobby-help]');
    return p;
  };
  const lucia = await join('Lucía');
  const marco = await join('Marco');
  const socks = [];
  for (const n of ['Nora', 'Iván']) {
    const s = io(BASE, { transports: ['websocket'], extraHeaders: { 'User-Agent': UA } });
    await new Promise(r => s.on('connect', r));
    s.emit('join', { playerId: 'fb-' + n, name: n });
    socks.push(s);
  }
  // Unlock audio on the TV with a click (as the operator does with the music button)
  await tv.mouse.click(683, 400);
  await sleep(300);
  const sfx = () => tv.evaluate(() => ({ ...PQSfx.stats, ready: PQSfx.ready() }));
  check((await sfx()).ready, 'TV: el clic desbloquea el audio (AudioContext en marcha)');

  console.log('\n[Partida] 3 fotos: Lucía acierta todo, Marco ✓✓✗, Nora ✓✗✓, Iván falla todo');
  await adm.click('button:has-text("Empezar Juego")');
  await tv.waitForFunction(() => document.body._x_dataStack[0].gameState === 'playing');
  const plan = { Lucía: [1, 1, 1], Marco: [1, 1, 0], Nora: [1, 0, 1], Iván: [0, 0, 0] };
  for (let r = 0; r < 3; r++) {
    const st = await adminState();
    const right = st.authors.find(a => a.id === st.currentPhoto.author_id);
    const wrong = st.authors.find(a => a.id !== right.id);
    check(!(await lucia.isVisible('[data-testid=reaction-bar]')) && !(await marco.isVisible('[data-testid=reaction-bar]')), `ronda ${r + 1} votando: sin barra de reacciones`);
    if (r === 0) {
      const sent = await lucia.evaluate(() => { const d = document.body._x_dataStack[0]; d.reactionCooldown = false; d.socket.emit('reaction', { emoji: '😂' }); return true; });
      await sleep(300);
      check(sent && (await tv.locator('[data-testid=tv-reaction]').count()) === 0, 'una reacción forzada mientras se vota no llega a la TV');
    }
    for (const [p, n] of [[lucia, 'Lucía'], [marco, 'Marco']]) await p.click(`button.pq-vote-btn:has-text("${plan[n][r] ? right.name : wrong.name}")`);
    socks.forEach((s, i) => { const n = ['Nora', 'Iván'][i]; s.emit('vote', { playerId: 'fb-' + n, authorId: plan[n][r] ? right.id : wrong.id, photoId: st.currentPhoto.id }); });
    await lucia.waitForSelector('text=Voto registrado');
    await sleep(300);
    const before = (await sfx()).played;
    await adm.click('button:has-text("Revelar Autor")');
    await tv.waitForFunction(() => document.body._x_dataStack[0].gameState === 'revealed');
    await sleep(500);
    check((await sfx()).played > before, `ronda ${r + 1}: sonido de revelación en la TV`);
    check(await lucia.isVisible('[data-testid=reaction-bar]'), `ronda ${r + 1} revelada: barra de reacciones visible`);
    if (r === 1) {
      check((await tv.locator('[data-testid=tv-streak]').allTextContents()).some(t => t.includes('🔥 2')), 'TV: «🔥 2» junto al nombre en el ranking');
      check((await lucia.textContent('[data-testid=player-streak]')).includes('🔥 2'), 'móvil: «🔥 2» junto al nombre');
      await marco.click('[data-testid=reaction-bar] button >> nth=3');
      await sleep(400);
      const rx = await tv.locator('[data-testid=tv-reaction]').allTextContents();
      check(rx.some(t => t.includes('👏') && t.includes('Marco')), 'TV: el emoji sube con el nombre del jugador', rx);
      const box = await tv.locator('[data-testid=tv-reaction]').first().boundingBox();
      check(box && (box.x + box.width < 1366 * 0.2 || box.x > 1366 * 0.8), 'TV: la reacción va por un borde, no por el centro', box);
      await shot(tv, '01-tv-reaccion-racha'); await shot(marco, '02-movil-reaccion');
      // Hint, emoji set by theme (live), two rows without horizontal scroll on iPhone 13 and Pixel 7
      check((await lucia.textContent('[data-testid=reaction-hint]')).trim() === 'Envía una reacción a la pantalla', 'móvil: «Envía una reacción a la pantalla» sobre la barra');
      const barEmojis = () => lucia.locator('[data-testid=reaction-bar] button').allTextContents();
      const theme0 = (await adminState()).theme;
      const sets = { none: '😂😮😍👏🙈📸😭🤦', navidad: '😂😮😍👏🙈📸😭🤦🎄🎅🎁⛄', halloween: '😂😮😍👏🙈📸😭🤦🎃👻🦇🕷️' };
      for (const [t, list] of Object.entries(sets)) {
        await api('POST', '/api/admin/theme', { theme: t });
        const ok = await lucia.waitForFunction((l) => [...document.querySelectorAll('[data-testid=reaction-bar] button')].map(b => b.textContent).join('') === l, list, { timeout: 3000 }).then(() => true, () => false);
        check(ok, `temática ${t} en caliente: barra ${list}`, await barEmojis());
        for (const [dev, vp] of [['iPhone 13', { width: 390, height: 664 }], ['Pixel 7', { width: 412, height: 839 }]]) {
          await lucia.setViewportSize(vp); await sleep(150);
          const m = await lucia.evaluate(() => {
            const bs = [...document.querySelectorAll('[data-testid=reaction-bar] button')].map(b => b.getBoundingClientRect());
            return { rows: new Set(bs.map(r => Math.round(r.top))).size, minSize: Math.min(...bs.map(r => Math.min(r.width, r.height))),
              inside: bs.every(r => r.left >= 0 && r.right <= innerWidth), hScroll: document.documentElement.scrollWidth > innerWidth };
          });
          check(m.rows === 2 && m.minSize >= 44 && m.inside && !m.hScroll, `${t} en ${dev}: ${m.rows} fila(s), botones ≥ 44 px, sin scroll horizontal`, m);
          if (t === 'navidad') await shot(lucia, `02b-movil-reacciones-navidad-${dev.replace(' ', '')}`);
        }
        if (t === 'navidad') {
          await sleep(1600);
          await marco.click('[data-testid=reaction-bar] button:has-text("🎅")');
          await sleep(500);
          check((await tv.locator('[data-testid=tv-reaction]').allTextContents()).some(x => x.includes('🎅')), 'TV: llega 🎅 de Navidad');
          for (const sad of ['😭', '🤦']) {
            await sleep(1600);
            await marco.click(`[data-testid=reaction-bar] button:has-text("${sad}")`);
            await sleep(500);
            check((await tv.locator('[data-testid=tv-reaction]').allTextContents()).some(x => x.includes(sad)), `TV: llega ${sad} (fijo)`);
          }
          await shot(tv, '02c-tv-reaccion-navidad');
        }
        if (t === 'halloween') {
          await sleep(1600);
          await marco.click('[data-testid=reaction-bar] button:has-text("👻")');
          await sleep(500);
          check((await tv.locator('[data-testid=tv-reaction]').allTextContents()).some(x => x.includes('👻')), 'TV: llega 👻 de Halloween');
        }
      }
      await api('POST', '/api/admin/theme', { theme: theme0 });
      await lucia.setViewportSize(devices['Pixel 7'].viewport);
    }
    if (r === 2) {
      check(await lucia.isVisible('[data-testid=streak-burst]'), 'móvil: animación al llegar a 3 aciertos seguidos');
      await shot(lucia, '03-movil-racha-3');
      check(await tv.isVisible('[data-testid=tv-ranking-hidden]'), 'TV: la última revelación no muestra el ranking');
      check(await lucia.isVisible('[data-testid=player-ranking-hidden]') && await adm.isVisible('[data-testid=admin-ranking-hidden]'), 'móvil y admin: ranking oculto en la última ronda');
      await shot(tv, '04-tv-ultima-revelacion');
    }
    if (r < 2) { await adm.click('button:has-text("Siguiente Foto")'); await sleep(900); }
  }

  console.log('\n[Podio]');
  await sleep(900); // 800 ms double-click guard on the round buttons
  await adm.click('button:has-text("Terminar Juego")');
  await tv.waitForSelector('[data-testid=tv-podium]');
  const placesShown = () => tv.locator('[data-testid=podium-names]').count();
  check((await tv.locator('[data-testid^=podium-step-]').count()) === 3 && (await placesShown()) === 0, 'TV: podio vacío con «?» en 3 escalones');
  check((await tv.locator('text=?').count()) >= 3, 'TV: tres «?»');
  check(await lucia.waitForSelector('[data-testid=player-podium-wait]', { state: 'visible', timeout: 3000 }).then(() => true, () => false), 'móvil: «¡Mira la pantalla!» sin puesto');
  await shot(tv, '05-tv-podio-vacio'); await shot(adm, '06-admin-podio'); await shot(lucia, '07-movil-podio-espera');

  // 3rd place, with a double click on the button
  const played0 = (await sfx()).played;
  await adm.dblclick('[data-testid=podium-next]');
  await sleep(500);
  check(await tv.evaluate(() => !!document.querySelector('.pq-podium-step.is-drum')), 'TV: el escalón tiembla durante el redoble');
  check((await sfx()).played > played0, 'TV: redoble antes del paso');
  await shot(tv, '08-tv-redoble');
  await sleep(1600);
  check((await placesShown()) === 1 && (await tv.textContent('[data-testid=podium-step-3]')).includes('Iván'), 'paso 1 (doble clic = un solo paso): 3º Iván');
  await shot(tv, '09-tv-podio-3'); await shot(adm, '10-admin-podio-3');

  await sleep(400);
  await adm.click('[data-testid=podium-next]');
  await sleep(2100);
  const second = await tv.textContent('[data-testid=podium-step-2]');
  check((await placesShown()) === 2 && second.includes('Marco') && second.includes('Nora') && second.includes('6 pts'), 'paso 2: empate Marco y Nora en el mismo escalón');
  check((await marco.textContent('[data-testid=player-place]')).includes('Has quedado 2º'), 'móvil de Marco: «Has quedado 2º» al salir su escalón');
  check(!(await lucia.isVisible('[data-testid=player-place]')), 'móvil de Lucía: todavía sin puesto');
  await shot(tv, '11-tv-podio-2'); await shot(marco, '12-movil-marco-2');

  // A phone reloads in the middle of the podium
  await marco.reload();
  await marco.waitForSelector('[data-testid=player-place]');
  check((await marco.textContent('[data-testid=player-place]')).includes('2º'), 'móvil recargado a mitad del podio: conserva su puesto');

  const played1 = (await sfx()).played;
  await sleep(400);
  await adm.click('[data-testid=podium-next]');
  await sleep(2300);
  check((await tv.textContent('[data-testid=podium-step-1]')).includes('Lucía'), 'paso 3: 1º Lucía');
  check(await tv.evaluate(() => !!document.querySelector('.pq-confetti')), 'TV: confeti en el 1º');
  check((await sfx()).played >= played1 + 2, 'TV: redoble + fanfarria en el 1º');
  await shot(tv, '13-tv-podio-1');
  await lucia.waitForSelector('[data-testid=player-summary]');
  const sum = await lucia.textContent('[data-testid=player-summary]');
  check(sum.includes('1º') && sum.includes('9') && sum.includes('3 / 3') && (await lucia.textContent('[data-testid=summary-streak]')).includes('3'), 'móvil: resumen (1º, 9 puntos, 3/3, racha 3)', sum);
  check((await marco.textContent('[data-testid=summary-correct]')).includes('2 / 3'), 'móvil de Marco: 2/3 aciertos');
  await shot(lucia, '14-movil-resumen'); await shot(adm, '15-admin-podio-hecho');

  // Reactions are allowed on the podium; then switched off live
  check(await lucia.isVisible('[data-testid=reaction-bar]'), 'podio: barra de reacciones visible');
  await adm.click('button:has-text("Ajustes")');
  await adm.uncheck('[data-testid=reactions-toggle]');
  await sleep(500);
  check(!(await lucia.isVisible('[data-testid=reaction-bar]')), 'Reacciones desactivadas: la barra desaparece sin recargar');
  await adm.check('[data-testid=reactions-toggle]');
  await sleep(500);
  check(await lucia.isVisible('[data-testid=reaction-bar]'), 'Reacciones activadas otra vez: vuelve la barra');
  await adm.uncheck('[data-testid=sfx-toggle]');
  await sleep(500);
  const off = await tv.evaluate(() => { const d = document.body._x_dataStack[0]; const n = PQSfx.stats.played; d.playSfx('tick'); return { enabled: d.sfx.enabled, played: PQSfx.stats.played - n }; });
  check(off.enabled === false && off.played === 0, 'Efectos desactivados: la TV deja de sonar sin recargar', off);
  await adm.check('[data-testid=sfx-toggle]');
  await adm.locator('[data-testid=sfx-volume]').fill('25');
  await adm.locator('[data-testid=sfx-volume]').dispatchEvent('change');
  await sleep(500);
  const on = await tv.evaluate(() => { const d = document.body._x_dataStack[0]; const n = PQSfx.stats.played; d.playSfx('tick'); return { enabled: d.sfx.enabled, volume: d.sfx.volume, played: PQSfx.stats.played - n }; });
  check(on.enabled && on.volume === 25 && on.played === 1, 'Efectos activados y volumen 25 % aplicados en caliente', on);
  await shot(adm, '16-admin-ajustes-diversion');

  await adm.click('button:has-text("Juego")');
  await adm.click('[data-testid=podium-ranking]');
  await sleep(800);
  check(!(await tv.isVisible('[data-testid=tv-podium]')) && (await tv.textContent('body')).includes('Resultados Finales'), 'Ver ranking completo: la TV pasa a la pantalla final');
  await shot(tv, '17-tv-ranking-completo');

  console.log('\n[Galería]');
  await adm.click('[data-testid=gallery-create]');
  await adm.waitForSelector('[data-testid=gallery-url]');
  const url = await adm.inputValue('[data-testid=gallery-url]');
  check(/\/galeria\/[A-Za-z0-9_-]{32}$/.test(url) && (await adm.textContent('[data-testid=gallery-link]')).includes('Caduca el'), 'admin: enlace con su caducidad', url);
  await adm.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
  await adm.click('[data-testid=gallery-copy]');
  await sleep(200);
  check((await adm.evaluate(() => navigator.clipboard.readText())) === url, 'botón Copiar: el enlace queda en el portapapeles');
  await shot(adm, '18-admin-galeria');
  const gal = await page('galeria', new URL(url).pathname, phone);
  check((await gal.locator('figure').count()) === 3 && (await gal.textContent('body')).includes('Lucía'), 'galería válida: 3 fotos y el podio');
  check((await gal.getAttribute('meta[name=robots]', 'content')).includes('noindex'), 'galería: noindex');
  await shot(gal, '19-galeria');
  const bad = await page('galeria-mala', '/galeria/' + 'A'.repeat(32), phone);
  check((await bad.textContent('body')).includes('Galería no disponible') && (await bad.locator('figure').count()) === 0, 'token inválido: «Galería no disponible»');
  await shot(bad, '20-galeria-no-disponible');

  console.log('\n[Audio y errores]');
  const final = await sfx();
  check(final.nodes > 0 && final.errors === 0, `TV: Web Audio creó ${final.nodes} nodos sin errores`, final);
  for (const [n, p] of [['Lucía', lucia], ['Marco', marco], ['admin', adm]]) {
    const s = await p.evaluate(() => ({ ...PQSfx.stats, ready: PQSfx.ready() }));
    check(s.nodes === 0 && s.played === 0 && !s.ready, `${n}: nunca crea audio`, s);
  }
  check(errors.length === 0, 'cero errores de JS en todas las páginas', errors);

  await browser.close();
  socks.forEach(s => s.close());
  await api('POST', '/api/admin/purge', { includeHistory: false });
  await api('POST', '/api/admin/tiebreak', { enabled: tiebreak0 });
  console.log(`\nCapturas en ${SHOTS}`);
  console.log(failures.length ? `\n=== ${failures.length} FALLO(S) ===\n - ${failures.join('\n - ')}` : '\n=== OK ===');
  process.exit(failures.length ? 1 : 0);
})().catch(e => { console.error('Error fatal:', e); process.exit(1); });
