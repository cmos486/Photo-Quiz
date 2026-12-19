# Changelog — rama review-evento

## Desempate por rapidez

- Ajuste nuevo *Ajustes → Desempate → Desempate por rapidez* (activado por defecto; `POST /api/admin/tiebreak`,
  `session.speed_tiebreak`; sobrevive a reset y «Borrar datos»; no se cambia con los resultados en pantalla).
- Activado: a igualdad de puntos va delante quien tenga menor tiempo medio de respuesta en sus aciertos
  (`elapsed_ms` ya guardado, fotos y preguntas); sin aciertos, detrás; empate también en tiempo, puesto
  compartido. Se aplica en el ranking final, el podio, «Has quedado Nº», el resumen, las medallas, el historial
  (puesto denso y marca de desempate) y la galería. Nota discreta «desempate por rapidez» en el podio y el
  ranking final. Desactivado: comportamiento anterior.
- Sin spoilers como antes: hasta el 1º, nada lleva puntos, puesto ni marca de desempate.
- Prueba: `test-tiebreak.js`. `test-fun.js` y `test-fun-browser.js` (empates compartiendo escalón) lo
  desactivan durante la prueba y lo restauran.

## Sin respuestas accidentales al cambiar de ronda

- Corrección (evento real): un toque en la barra de reacciones justo cuando el admin pasaba de ronda caía en un
  botón de respuesta y contestaba sin querer. Ahora, al empezar cada ronda (foto o pregunta), los botones de
  voto / respuesta del móvil salen atenuados y deshabilitados 1,5 s (`ROUND_INPUT_LOCK_MS`) y luego se activan.
- Medido desde el inicio de la ronda en el servidor (`roundElapsedMs`): recargar o reconectar con la ronda
  empezada hace más de 1,5 s da botones activos al momento. Igual para todos: el modo rápido no cambia.
- Prueba: `test-round-lock-browser.js`.

## Reacciones tristes

- 😭 y 🤦 se añaden al juego fijo de reacciones: 8 fijos (😂 😮 😍 👏 🙈 📸 😭 🤦) más los 4 de la temática.
  Móvil: seis por fila, dos filas, sin scroll horizontal en iPhone 13 ni Pixel 7. Ayuda, README y tests
  (`test-fun.js`, `test-fun-browser.js`) actualizados.

## Música de la TV sin silencios

- Corrección (evento real): la música de la TV se quedaba muda 1-2 min y luego volvía. Causa: `navidad.mp3`
  tiene un tramo de 126 s de silencio dentro del fichero (16:47–18:54), más huecos de 2–6 s entre canciones y
  3,9 s de silencio al final (hueco en cada vuelta del bucle); `ambient.mp3`, huecos de 5 s. No era el código del
  duck ni ningún cambio de estado (ninguno pausa ni cambia la pista si la URL no cambia).
- El servidor detecta los silencios de cada pista con ffmpeg (añadido a la imagen Docker) y la TV los salta
  (`GET /api/music-gaps/:file`); un silencio final vuelve al principio. Nunca más de ~0,5 s de silencio.
- Duck: con efectos solapados dura hasta el final del más largo y el volumen se calcula siempre a partir del
  configurado (cambiarlo durante un efecto ya no lo deja sin duck). Red de seguridad: si la pista acaba o se para
  sola sin silenciarla, vuelve a arrancar.
- Prueba: `test-tv-music-gaps-browser.js`.

## Música y efectos con un solo clic en la TV

- Corrección: un clic en la TV desbloqueaba los efectos y quitaba el aviso, pero la música no arrancaba hasta
  pulsar «Activar música». Ahora la música está activada por defecto: suena al cargar si el navegador lo permite
  y, si no, el mismo clic en cualquier parte de la TV arranca efectos y música.
- El botón de música solo silencia / reactiva; el silencio se recuerda en ese navegador.
- El aviso «Sonido bloqueado» sigue mientras falte algo que debería sonar (efectos activados o música no
  silenciada) y desaparece cuando todo suena.
- Prueba: `test-tv-music-browser.js` (Chrome; Firefox si está instalado en Playwright).

## Aviso de sonido bloqueado: arriba a la derecha

- El aviso «🔇 Sonido bloqueado» pasa del centro a la esquina superior derecha (en las rondas, a la izquierda del
  contador de ronda): ya no tapa el título del lobby a 1366x768 ni nada de las rondas.
- `test-tv-audio-browser.js` comprueba que no se solapa con ningún elemento visible de la TV en el lobby (Navidad,
  20 jugadores), la ronda de foto y la de pregunta (votando y reveladas), a 1920x1080 y 1366x768.

## Instrucciones en el lobby de la TV

- La TV, en el lobby, muestra «Cómo se juega» junto al QR: las 4 líneas del móvil (misma fuente, `howToPlay()`),
  más reacciones (solo si están activadas) y racha, con icono a la izquierda y letra grande. El QR sigue a 400 px
  en 1920x1080 (algo menor en pantallas bajas) y la lista de jugadores sigue visible, sin scroll. Solo en el lobby.
- Móvil: la línea de puntos pasa a «Cada ronda muestra cuántos puntos vale» (la misma que la TV).
- Prueba: `test-tv-lobby-browser.js`.

## Reacciones por temática

- Móvil: línea «Envía una reacción a la pantalla» sobre la barra; botones de 48 px, seis por fila, sin scroll
  horizontal.
- Emojis: fijos 😂 😮 😍 👏 🙈 📸 más los de la temática activa (Navidad 🎄 🎅 🎁 ⛄, Halloween 🎃 👻 🦇 🕷️). El
  servidor acepta solo esa unión; cambiar la temática actualiza la barra en caliente. Límites y fases, igual.
- Pruebas: `test-fun.js` y `test-fun-browser.js` cubren texto, listas por temática, cambio en caliente, rechazo de
  emojis de otra temática y llegada a la TV.

## Textos del jugador para fotos y preguntas

- Portada («Fotos y preguntas: acierta y suma puntos») y «Cómo se juega» del lobby genéricos: en cada ronda una
  foto o una pregunta; si es foto, quién la hizo; si es pregunta, la respuesta correcta; los puntos salen en
  pantalla. Antes solo hablaban de fotos (o dependían del modo de la partida anterior).
- Estado del móvil durante la ronda: «Respondiendo» en las preguntas («Votando» en las fotos).
- Prueba: `test-player-texts-browser.js`.

## Aviso de sonido bloqueado en la TV

- Si el navegador de la TV bloquea el audio (AudioContext suspendido o `play()` de la música rechazado), la TV
  muestra arriba en el centro «🔇 Sonido bloqueado: haz clic en la pantalla», que desaparece solo al
  desbloquearse. No sale con efectos desactivados y sin música, ni en móviles ni en admin. La TV intenta
  arrancar el audio al cargar, así que con la reproducción automática permitida no hace falta ningún clic.
- Ayuda y README: cómo permitir la reproducción automática (Firefox: permiso del sitio; Chrome:
  `--autoplay-policy=no-user-gesture-required`).
- Prueba: `test-tv-audio-browser.js`.

## Podio, sonido, reacciones, racha, resumen y galería

- **Podio final paso a paso**: al terminar, la TV muestra un podio con «?»; el admin revela 3º, 2º y 1º
  (redoble, el escalón sube, confeti en el 1º) y después el ranking completo. Empates en el mismo escalón;
  menos escalones si hay menos de 3 puntuaciones distintas. Paso persistido (`session.podium_step`); en
  automático avanza solo. **Sin spoilers**: desde la última revelación hasta el 1º nadie recibe puntuaciones
  (sockets ni `/api/state`, tampoco el admin), `game_finished` ya no lleva el ranking y cada paso emite solo su
  escalón. La partida se archiva al revelar el 1º (antes, al terminar).
- **Efectos de sonido** en la TV con Web Audio (sin ficheros): ronda, revelación, ranking, redoble, fanfarria y
  tic-tac en automático; cascabeles con Navidad; la música baja mientras suenan. Interruptor y volumen propio.
- **Reacciones**: 5 emojis del móvil a la TV al revelar y en el podio; validadas y limitadas en el servidor
  (1 cada 1,5 s por jugador, 10/s en total), no se guardan. Interruptor en Ajustes.
- **Racha** «🔥 N» (desde 2) junto al nombre, calculada desde las respuestas guardadas; animación al llegar a 3.
- **Resumen post-partida** en el móvil al salir el 1º: puesto, puntos, aciertos, racha máxima, fotos/preguntas.
- **Galería compartible**: enlace de 7 días, revocable, con las fotos, su autor, sus puntos y el podio; noindex.
- **Ayuda**: rondas de pregunta en el flujo y en automático, la fusión mueve también respuestas de preguntas,
  ventana del modo rápido de 5 a 120 s, y un apartado sobre todo lo anterior.
- Pruebas: `test-fun.js` y `test-fun-browser.js`; `test-load.js`, `rehearsal.js` y `test-auto-advance.js`
  revelan el podio antes de comprobar puntuaciones e historial.

## Temas v2 (Halloween y Navidad)

- Cada tema cambia colores, fondos y títulos en **TV, móvil y admin**, no solo los iconos. `none` no cambia.
- **Halloween**: noche morada, naranja calabaza, títulos en *Creepster*. **Navidad**: crema, rojo, verde abeto
  y dorado, títulos en *Mountains of Christmas*; móvil claro con cabecera roja y franja de bastón de caramelo;
  TV verde abeto con guirnalda de luces.
- **TV**: murciélagos (Halloween) o nieve (Navidad) en un único canvas con `requestAnimationFrame`; solo existen
  en su tema, cambian en vivo con el tema y respetan `prefers-reduced-motion`. Móvil y admin sin animaciones.
- Sistema: tokens CSS por tema y vista (`--pq-bg`, `--pq-card`, `--pq-accent`…), clases `pq-*` y
  equivalencias de utilidades de Tailwind acotadas al tema, sin cambiar la lógica del juego.
- Las tipografías se cargan sin bloquear el render (antes un `<link>` bloqueante habría retrasado la página
  entera con mala conexión).
- `samples/`: muestra de diseño de la fase 1 (no la carga la app).

## Ayuda en el panel y para los jugadores

- **Pestaña «Ayuda» en el admin** (solo tras el login): flujo de un evento, consejo para evitar duplicados
  (abrir el enlace en el navegador habitual; el truco de `?view=player` en la URL del QR), fusionar paso a
  paso, modos manual y automático con sus tiempos actuales, temáticas y música, y limpieza.
- **Pantalla de inicio**: bienvenida breve y **Jugar** como botón principal grande, con «Toca aquí para
  entrar»; TV y Admin quedan como accesos secundarios («Solo organizadores»).
- **Nombre**: «¿Cómo te llamas?», indicación clara y botón **Entrar** a todo el ancho.
- **Sala de espera del jugador**: «¡Ya estás dentro!» y cómo se juega en 3 líneas con iconos (foto en la TV,
  toca quién la hizo, +3 por acierto), más «Deja esta página abierta». Respeta la temática activa.
- README al día: identidad persistente y su límite, fusión, modo de avance, tabla de ajustes del panel.
- Solo texto e interfaz: no cambia la lógica del juego.
- **Recordatorio de no salir de la página**: durante la partida, una línea discreta bajo la cabecera del
  móvil («No cierres esta página ni cambies de app para no perder tu sitio»). Al volver de otra app o
  pestaña tras más de 1 s fuera, aviso efímero «👋 ¡De nuevo aquí! Sigues en la partida» (3,5 s, no
  intercepta toques). Es solo visual: no bloquea la salida ni toca el socket.
- El mismo recordatorio aparece también en la **sala de espera** (donde más se tiende a cambiar de app),
  en lugar del discreto «Deja esta página abierta»: un solo aviso, sin duplicados.

## Modo automático de avance (`32f5578`)

- **Modo manual** (por defecto, sin cambios): el admin revela y pasa de foto.
- **Modo automático**: lo decide el SERVIDOR.
  - **Revelación**: cuando todos los jugadores conectados ahora mismo han votado (la misma noción de
    «conectados» que el contador de votos de la TV), revela solo.
  - **Avance**: tras un delay configurable pasa a la siguiente foto; tras la última, va al ranking final.
  - **Botones manuales**: siguen activos y se adelantan; el automático respeta lo que hizo el admin.
  - **Red de seguridad**: un tiempo máximo por foto (por defecto 60 s) revela aunque falten votos. Si no
    queda nadie conectado no se revela por votos; espera a esa red.
  - **Desconexiones**: si un jugador se desconecta y con eso ya han votado todos los demás, revela. Se
    espera 1,5 s para no contar una recarga de página como irse.
- **Un solo temporizador pendiente**, etiquetado con fase y foto (`reveal:<foto>` / `next:<foto>`), que
  vuelve a validar el estado al dispararse.
  - Revelar o pasar a mano, cambiar de modo, terminar, resetear o «Borrar todo» lo cancelan.
  - No hay doble avance ni temporizadores huérfanos.
  - Tras reiniciar el servidor, el modo automático se reanuda.
- **Ajustes** (`POST /api/admin/auto`, con auth de admin; se guardan en `session`):
  - Modo `manual` / `auto`.
  - Pausa tras revelar: 1-10 s, por defecto 3.
  - Tiempo máximo por foto: 10-600 s, por defecto 60.
- **Interruptor en caliente** en la pestaña Juego del admin.
- **Cuenta atrás**:
  - TV: «Siguiente foto en N s» / «Ranking final en N s».
  - Admin: además, el tiempo máximo restante.
  - `state_update` y `/api/state` incluyen `autoMode`, `autoDelay`, `autoTimeout` y `autoPending`.
- `test-auto-advance.js`: prueba de tiempos, bloqueos, carreras y temporizadores (solo en local).

## Identidad del jugador y fusión de duplicados (`c145fc2`)

Contexto: en el evento, quien escaneaba el QR desde la app de la cámara jugaba en una vista de navegador
efímera; al cambiar de app la vista se cerraba y al volver (ya desde el navegador normal) aparecía como
un jugador nuevo con el mismo nombre.

- **Identidad persistente en el mismo navegador**: el `playerId` y el nombre se guardan en `localStorage`.
  Al recargar, o al volver tras cerrar la pestaña o bloquear el móvil, el cliente reconecta automáticamente
  al MISMO jugador, con su nombre, votos y puntos, sin duplicarlo. Los accesos a `localStorage` y
  `sessionStorage` van envueltos en try/catch: con el almacenamiento bloqueado el juego funciona igual,
  pero sin recordar al jugador. Un `playerId` desconocido, o borrado con "Borrar todo", crea un jugador
  nuevo normal. **Límite**: dos navegadores distintos (vista de cámara y navegador normal) no comparten
  `localStorage`; ese caso se resuelve fusionando.
- **Fusionar jugadores desde el panel admin** (`POST /api/admin/players/merge`, con auth de admin): se elige
  un jugador destino y uno o varios a fusionar, con confirmación previa. Los puntos se suman y los votos
  pasan al destino. Si dos jugadores votaron la misma foto, queda un solo voto: el del destino o, si el
  destino no la votó, el del primer fusionado. Los puntos de ese voto descartado no se suman. Los
  fusionados desaparecen de la lista y del ranking, y TV y móviles se actualizan en vivo.
- **Los móviles de los jugadores fusionados pasan a ser el destino**: al momento si están conectados, y si
  vuelven más tarde con su id antiguo, este redirige al destino (tabla `player_aliases`, que se vacía con
  "Borrar todo"). Así el duplicado no reaparece.
- `test-identity-merge.js`: prueba en Chrome real de ambos casos, solo contra un servidor local.

## Temáticas, música y rendimiento (`8f14c0d` … `8990325`)

### Funcional
- **Autores siempre al día en todos los clientes** (`39c330f`): `state_update` incluye la lista de autores
  y, al revelar, el nombre del autor. Una TV o móvil abiertos antes de crear los autores ya muestran
  botones de voto, barras y nombre revelado sin recargar. `/api/state` incluye `currentPhotoAuthorName`
  para recuperar el nombre al recargar durante la revelación. Nunca se envía el autor mientras se vota.
- **Límite de subida de 5 MB por foto** (`8f14c0d`): `MAX_UPLOAD_MB` (por defecto 5, configurable por env),
  413 con JSON `{error, code: FILE_TOO_LARGE, maxUploadMB}`, otros errores de subida 400 con código.
  `/api/state` expone `maxUploadMB` y el panel comprueba el tamaño antes de subir.
- **Temática visual** (`c001999`): `none` / `halloween` / `navidad` desde Ajustes del admin
  (`POST /api/admin/theme`), aplicada en TV y móviles en vivo. `none` = aspecto original.
- **Música de fondo solo en la TV** (`c001999`, `8990325`): MP3 en `audio/` (bind mount de solo lectura,
  no versionados): `ambient.mp3`, `halloween.mp3`, `navidad.mp3`, con `ambient.mp3` como fallback común.
  Reproductor nativo en bucle, arranca en pausa (botón de activar, pausa y volumen). Sin fichero aplicable
  no se pide nada; `/audio/<inexistente>` devuelve 404.

### Rendimiento
- **Tailwind precompilado** (`11a95e6`): `tailwind.css` generado una vez y commiteado en lugar del CDN que
  compilaba en el navegador. Mismo aspecto (comparado píxel a píxel) y carga de la página ~5× más rápida.
  Regenerar con `npm run build:css`.

### Operación / pruebas
- Volumen `./audio:/app/audio:ro` en `docker-compose.yml`; el `Dockerfile` copia `tailwind.css`.
- Scripts de ensayo ampliados: navegador real (`rehearsal-browser.js`), estado del cliente
  (`test-client-state.js`), límite de subida (`test-upload-limit.js`), y en `rehearsal.js` User-Agent de
  navegador, `--authors` / `--photos-per-author` e integridad por ronda.

## Robustez para evento en directo (`ef3e9b9`, `009abce`, `6b184f5`)

### Bloqueantes corregidos
- **Crash por payload malformado**: un `join`/`vote` con tipos inesperados tumbaba el proceso. Ahora se validan tipos, cada handler de socket va envuelto en try/catch y hay red de seguridad `uncaughtException`.
- **Doble "Siguiente" saltaba fotos**: `/api/game/next` solo funciona desde `revealed`.
- **Rate limit global detrás del proxy**: eliminado en `/api/upload` (ya protegido por auth admin). `trust proxy` configurado (`TRUST_PROXY`) para que el limitador de login vea la IP real.

### Funcional
- **Resultado de ronda al reconectar**: `vote_status` incluye el resultado (acierto/puntos/autor) si la foto ya está revelada.
- **Confirmación de voto**: el voto usa ack del servidor; el cliente muestra "Enviando…", reintenta hasta 5 veces (re-join si hace falta) y avisa si la votación ya se cerró. Votos duplicados son idempotentes; votos para una foto anterior se rechazan.
- **Contador fantasma**: el denominador "X/Y votos" es jugadores online ∪ los que ya votaron, no todos los jugadores históricos.
- **Errores de subida visibles**: progreso por foto, resumen y alerta con el motivo (incl. 413 no-JSON del proxy). Backend devuelve 413/400 JSON y valida que el autor existe.
- **Candado de borrado**: no se pueden borrar fotos/autores fuera del lobby (409).
- **Historial duplicado**: flag `archived` evita archivar la misma partida en finish + reset o doble finish.
- Jugador con varias pestañas ya no aparece offline al cerrar una (rooms por jugador).
- Nombre inválido tras sanitizar → `join_error` visible en vez de "unido" fantasma.
- Indicador "Reconectando…" en la vista de jugador.

### Configuración / operación
- `MAX_UPLOAD_MB` (entonces 14 por defecto; desde `8f14c0d`, 5), `TRUST_PROXY` en docker-compose y `.env.example`.
- Purga automática: log explícito al arrancar y antes de borrar; nunca purga con partida en curso.
- `GET /api/admin/whoami` (admin) para validar la IP que ve Express.
- `rehearsal.js`: ensayo general automatizado (joins en ráfaga, votos con ack, reconexiones forzadas, voto doble/tardío, coherencia de contadores, reinicio a mitad de partida, historial).
