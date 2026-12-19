#!/usr/bin/env node
/**
 * Música de la TV sin huecos (Chrome, Playwright). Reproduce el fallo del evento: navidad.mp3 tiene un tramo
 * de 2 min de silencio y la TV se quedaba muda; además el bucle tenía hueco por el silencio final de la pista.
 *
 * Uso (SOLO local; temática «ninguna»; no crea datos de juego):
 *   ADMIN_PASSWORD=xxx node test-tv-music-gaps-browser.js http://localhost:3999 [--audio-dir ./audio]
 *
 * Genera con ffmpeg audio/ambient.mp3 (si no existe; lo borra al acabar): 2 s de tono, 6 s de silencio,
 * 2 s de tono y 3 s de silencio final. Durante ~30 s de reproducción comprueba:
 *  - la música nunca está en silencio más de 1 s seguido (ni en el hueco, ni en la cola, ni al dar la vuelta)
 *  - la pista vuelve a empezar al acabar (bucle)
 *  - tras ráfagas de efectos solapados (largos y cortos) el volumen vuelve exactamente al configurado
 *  - cero errores de JS
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');

const args = process.argv.slice(2);
const BASE = (args.find(a => /^https?:/.test(a)) || 'http://localhost:3999').replace(/\/$/, '');
const AUDIO_DIR = args.includes('--audio-dir') ? args[args.indexOf('--audio-dir') + 1] : path.join(__dirname, 'audio');
const PASS = process.env.ADMIN_PASSWORD;
const UA = 'Mozilla/5.0 PhotoQuizTvMusicGapsTest/1.0';
const failures = [];
const check = (c, m, extra) => { console.log(`  ${c ? '✓' : '✗'} ${m}${!c && extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''}`); if (!c) failures.push(m); return c; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
// Sound / silence layout of the generated track (seconds)
const SILENT = [[2, 8], [10, 13]];
const TRACK_LEN = 13;

async function api(method, url, body, token = '') {
  const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', 'X-Admin-Token': token, 'User-Agent': UA }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

(async () => {
  if (!PASS) { console.error('Falta ADMIN_PASSWORD'); process.exit(2); }
  if (/photo-quiz\.cmos486\.es/.test(BASE)) { console.error('ABORTADO: solo contra instancias locales'); process.exit(2); }
  const track = path.join(AUDIO_DIR, 'ambient.mp3');
  let created = false;
  if (!fs.existsSync(track)) {
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=6',
      '-f', 'lavfi', '-i', 'sine=frequency=660:duration=2', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=3',
      '-filter_complex', '[0][1][2][3]concat=n=4:v=0:a=1', '-ar', '44100', '-ac', '1', '-b:a', '64k', track]);
    created = true;
  } else console.log('(audio/ambient.mp3 ya existe: se usa tal cual; el test asume la pista sintética)');
  const errors = [];
  let browser;
  try {
    const token = (await api('POST', '/api/admin/login', { password: PASS })).data.token;
    const st = (await api('GET', '/api/state')).data;
    if (st.theme !== 'none') { console.error('ABORTADO: la temática debe ser «ninguna»'); process.exit(3); }
    if (!st.sfx.enabled) { console.error('ABORTADO: los efectos deben estar activados en Ajustes'); process.exit(3); }
    void token;

    browser = await chromium.launch({ channel: 'chrome', args: ['--autoplay-policy=no-user-gesture-required'] });
    const tv = await (await browser.newContext({ userAgent: UA, viewport: { width: 1366, height: 768 } })).newPage();
    tv.on('pageerror', e => errors.push(e.message));
    tv.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await tv.goto(BASE + '/?view=tv');
    await tv.waitForFunction(() => { const a = document.querySelector('audio'); return a && !a.paused && a.currentTime > 0; }, null, { timeout: 8000 }).catch(() => {});

    console.log('\n[Huecos de silencio y bucle]');
    // Sample the music every 100 ms: it is "silent" when paused, muted volume, or inside a silent stretch.
    const samples = await tv.evaluate(async ({ SILENT, ms }) => {
      const a = document.querySelector('audio');
      const out = [];
      const t0 = performance.now();
      while (performance.now() - t0 < ms) {
        const t = a.currentTime;
        const silent = a.paused || a.volume === 0 || SILENT.some(([s, e]) => t >= s + 0.05 && t < e - 0.05);
        out.push({ at: performance.now() - t0, t, silent });
        await new Promise(r => setTimeout(r, 100));
      }
      return out;
    }, { SILENT, ms: 30000 });
    let longest = 0, runStart = null, where = null;
    for (const s of samples) {
      if (s.silent) { if (runStart === null) runStart = s.at; if (s.at - runStart > longest) { longest = s.at - runStart; where = s; } } else runStart = null;
    }
    const loops = samples.filter((s, i) => i && s.t + 1 < samples[i - 1].t).length;
    check(longest <= 1000, `nunca en silencio más de 1 s (máximo ${Math.round(longest)} ms)`, { longest, where });
    check(loops >= 2, `la pista vuelve a empezar al acabar (${loops} vueltas en 30 s)`, { loops });

    console.log('\n[Efectos solapados y volumen]');
    const vol = await tv.evaluate(async () => {
      const d = document.body._x_dataStack[0];
      const a = document.querySelector('audio');
      d.musicVolume = 0.45; d.setMusicVolume();
      const ducked = [];
      // Long effect, then short ones on top, then a long one again, and a volume change mid-duck
      PQSfx.play('fanfare'); await new Promise(r => setTimeout(r, 150)); ducked.push(a.volume);
      for (let i = 0; i < 6; i++) { PQSfx.play('tick'); PQSfx.play('roundStart'); await new Promise(r => setTimeout(r, 120)); }
      await new Promise(r => setTimeout(r, 600));
      ducked.push(a.volume); // short ones over, still inside the fanfare (2.2 s): must stay ducked
      PQSfx.play('drumroll'); PQSfx.play('reveal', { xmas: true }); PQSfx.play('rankShuffle');
      d.musicVolume = 0.6; d.setMusicVolume(); ducked.push(a.volume);
      await new Promise(r => setTimeout(r, 3200));
      return { ducked, final: a.volume, want: d.musicVolume };
    });
    const near = (v, w) => Math.abs(v - w) < 0.005;
    check(near(vol.ducked[0], 0.45 * 0.3), 'durante un efecto la música baja (sin llegar a 0)', vol);
    check(near(vol.ducked[1], 0.45 * 0.3), 'efectos cortos encima de uno largo no cortan el duck del largo', vol);
    check(near(vol.ducked[2], 0.6 * 0.3), 'cambiar el volumen durante un duck respeta el duck', vol);
    check(Math.abs(vol.final - vol.want) < 1e-9, `al acabar vuelve exactamente al volumen configurado (${vol.final} = ${vol.want})`, vol);
    const playing = await tv.evaluate(async () => { const a = document.querySelector('audio'); const t = a.currentTime; await new Promise(r => setTimeout(r, 500)); return !a.paused && a.currentTime !== t; });
    check(playing, 'la música sigue sonando tras los efectos');
    check(errors.length === 0, 'cero errores de JS', errors);
  } finally {
    if (browser) await browser.close();
    if (created) fs.rmSync(track, { force: true });
  }
  console.log(failures.length ? `\n=== ${failures.length} FALLO(S) ===\n - ${failures.join('\n - ')}` : '\n=== OK ===');
  process.exit(failures.length ? 1 : 0);
})().catch(e => { console.error('Error fatal:', e); process.exit(1); });
