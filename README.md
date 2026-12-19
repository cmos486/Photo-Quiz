# Photo Quiz

Aplicación web para eventos de grupos fotográficos: los participantes adivinan quién tomó cada foto.
Funciona en tiempo real desde el móvil de cada jugador, con una pantalla TV para la sala y un panel de
administración. Pensada para 15–20 jugadores simultáneos en la misma WiFi.

## Flujo del juego

1. El **admin** crea autores y sube sus fotos desde el panel de administración.
2. Los **jugadores** entran escaneando el QR de la pantalla TV (o abriendo la URL) y eligen un nombre.
3. El admin **empieza** el juego: las fotos se barajan y se muestran una a una en la TV.
4. Cada jugador **vota** en su móvil quién cree que hizo la foto.
5. Se **revela** el autor: la TV muestra el nombre y el ranking; cada móvil ve si acertó. En la **última
   ronda** el ranking ya no se muestra: lo revela el podio.
6. **Siguiente** foto, hasta acabar → **podio paso a paso** (3º, 2º, 1º) → ranking completo. La partida se
   guarda en el historial al revelarse el 1º (ver [Podio y diversión](#podio-y-diversión)).

Revelar y pasar de foto lo hace el admin (**modo manual**, por defecto) o el servidor solo (**modo
automático**, ver [Modo de avance](#modo-de-avance-manual-o-automático)).

Puntuación: cada acierto suma **los puntos de esa ronda** (de 1 a 10 por foto y por pregunta; 3 por defecto), 0
por fallo; fotos y preguntas suman en el mismo ranking. Opcionalmente, el **modo rápido** da más puntos a quien
acierta antes (ver [Puntos por ronda y modo rápido](#puntos-por-ronda-y-modo-rápido)).

Además de las rondas de foto, la partida puede incluir **preguntas de opción múltiple** tipo Kahoot (ver
[Modos de juego y preguntas](#modos-de-juego-y-preguntas)).

## Modos de juego y preguntas

El admin elige el modo en *Juego → Control del Juego* antes de empezar:

| Modo | Rondas | Para empezar hace falta |
|---|---|---|
| 📷 **Solo fotos** (`photos`, por defecto) | Las fotos en orden aleatorio. Exactamente el comportamiento de siempre. | Al menos una foto |
| 🔀 **Fotos + preguntas** (`mixed`) | Alterna foto, pregunta, foto, pregunta… empezando por foto. Lo que sobre (fotos o preguntas) va al final seguido. | Al menos una foto y un lote marcado con preguntas |
| 🧠 **Solo preguntas** (`questions`) | Solo preguntas. No hacen falta autores ni fotos. | Un lote marcado con preguntas |

- En los modos con preguntas se marcan los **lotes** a usar y, dentro de cada uno, las preguntas. Con *Orden
  aleatorio* desactivado van en el orden del lote y los lotes en el orden en que se marcaron. Las fotos se
  barajan como siempre.
- Bajo el selector se ve el resumen: «N fotos», «N fotos + M preguntas» o «M preguntas».
- La secuencia de rondas se guarda en la BD al empezar (`session.mode`, `session.item_sequence`, y
  `current_photo_index` pasa a ser el índice de la ronda): sobrevive a un reinicio del contenedor. Las preguntas
  se guardan como copia, así que editar o borrar un lote durante la partida no la afecta.
- **Elegir preguntas y cuántas**: al marcar un lote se despliegan sus preguntas, todas marcadas, con
  botones *Todas* / *Ninguna*. *Usar solo N preguntas* limita la cantidad (vacío = todas las marcadas) e
  *Igualar a fotos* pone N = número de fotos (p. ej. 12 fotos → 12 preguntas, sin sobrantes en mixto).
  *Orden aleatorio* (activado por defecto) baraja las marcadas antes de coger N; desactivado, respeta el orden
  de los lotes y de las preguntas dentro de cada lote. El resumen muestra «N fotos + M preguntas» con
  M = mín(N, marcadas) y avisa si en mixto sobran fotos o preguntas.
- `POST /api/game/start` acepta `{ mode, batchIds, questionIds, questionCount, shuffleQuestions, speedMode,
  speedWindow }` (los dos últimos, en [modo rápido](#puntos-por-ronda-y-modo-rápido)). Sin `mode` =
  `photos`. `questionIds` (lista de ids, sin repetir) tiene prioridad sobre `batchIds`; se barajan si
  `shuffleQuestions` (por defecto `true` con `questionIds`) y se recortan a `questionCount` (entero ≥ 1; si es
  mayor que las elegidas se usan todas). Solo con `batchIds` funciona como antes: todas las preguntas de esos
  lotes, en orden (salvo `shuffleQuestions: true`). Responde 400 a ids inexistentes o repetidos, `questionCount`
  no entero o < 1, `shuffleQuestions` no booleano y `questionIds`/`questionCount` en modo `photos`.

**Crear lotes** (*Admin → 🧠 Preguntas*): crea un lote con nombre y añade preguntas. Cada pregunta tiene un texto,
entre 2 y 4 opciones y **una** correcta (el círculo junto a la opción). Se pueden renombrar y borrar lotes
(borrar pide confirmación y elimina sus preguntas) y editar o borrar preguntas; no hay reordenación. Se validan
en el navegador y en el servidor: texto obligatorio, 2–4 opciones no vacías, `correct_index` dentro de rango. El
servidor quita etiquetas HTML y **recorta sin avisar** el nombre del lote a 80 caracteres, el texto a 300 y cada
opción a 100 (el formulario ya limita con `maxlength`). Se admiten nombres de lote repetidos. API (requiere token de admin, como el resto del panel): `GET/POST /api/admin/batches`,
`PUT/DELETE /api/admin/batches/:id`, `GET/POST /api/admin/batches/:id/questions`,
`PUT/DELETE /api/admin/questions/:id`. Las preguntas llevan además `points` (ver abajo).

**Los lotes se conservan**: no los borran *Resetear*, ni *Borrar datos* / *Borrar TODO*, ni la purga automática
(solo se borran las respuestas de la partida). Ver también [Comandos de gestión](#comandos-de-gestión).

**Una ronda de pregunta** sigue el mismo flujo que una foto (Revelar → Siguiente, manual o automático; sin
temporizador):
- **TV**: la pregunta en grande, las opciones en una rejilla 2×2 (letra y color por opción) y «X/Y respuestas».
  No se ve qué ha votado cada uno hasta revelar. Al revelar se marca la correcta, se atenúan las demás y se
  muestra cuántos eligieron cada opción.
- **Móvil**: número de ronda, la pregunta y un botón grande por opción. Tras responder, «Respuesta registrada»
  (no se puede cambiar). Al revelar, «Correcto +N» con los puntos realmente concedidos o «Incorrecto, era: …».
- **Admin**: tipo y texto de la ronda actual, respuestas recibidas y los botones de siempre.
- La respuesta correcta **nunca** llega a la TV ni a los móviles antes de revelar (ni por eventos ni por
  `GET /api/state`).

Socket.io: los eventos existentes no cambian de nombre. Sus payloads llevan `itemType` (`photo` | `question`).
`state_update` incluye `mode`, `itemIndex`, `totalItems` y, en preguntas, `question { id, text, options }`
(más `questionReveal { correctIndex, counts }` solo tras revelar). Nuevo evento del jugador:
`answer { playerId, optionIndex, questionId? }`, con ack como `vote`. `revealed` / `vote_result` de una
pregunta llevan `correctIndex`, `correctText` y (en `revealed`) el recuento por opción `counts`. Las respuestas
se guardan en la tabla `question_votes`.

### Puntos por ronda y modo rápido

- **Puntos**: cada foto y cada pregunta tiene `points`, entero de 1 a 10 (límites constantes en `POINTS` de
  `server.js`, enviados al cliente en `/api/state` → `pointsLimits`). Se editan en el admin:
  - **fotos**: campo numérico en cada miniatura (*Juego → Autores y Fotos*);
  - **preguntas**: campo numérico junto a cada pregunta de la lista con casillas del panel de inicio (*Juego*, modos
    con preguntas) y campo *Puntos* del formulario de *Preguntas* («N pts» en su lista). Los dos editan el mismo dato
    y se ven igual sin recargar; editar desde *Juego* no toca las casillas marcadas ni el resto de la selección.
  API (admin): `PUT /api/photo/:id { points }` y `points` en `POST`/`PUT` de preguntas (en `PUT`, sin `points` se
  conserva el actual; la lista de *Juego* usa este mismo `PUT` con el resto de campos sin cambiar). Cualquier
  valor que no sea un entero de 1 a 10 → 400 sin cambios.
- **Valores por defecto** (*Ajustes → Puntos por defecto*): «Puntos por defecto de las fotos» y «de las
  preguntas», 3 de fábrica. Una foto al subirla y una pregunta nueva sin `points` toman el valor configurado en
  ese momento (el formulario de nueva pregunta lo muestra precargado); las existentes conservan el suyo. Se guardan
  como los demás ajustes, en la fila de `session` (`default_photo_points`, `default_question_points`), que
  *Resetear*, *Borrar datos* y la purga automática actualizan pero no borran, así que se conservan. Se envían en
  `/api/state` y `state_update` → `pointsDefaults { photo, question }`. API (admin):
  `POST /api/admin/points-defaults { photo?, question? }` (400 si no es entero de 1 a 10).
- **Aplicar a todas**: botón junto a cada valor por defecto que lo pone en todas las fotos subidas o en todas las
  preguntas de todos los lotes, tras una confirmación que dice cuántas cambian («Se cambiarán X de N»). Solo en
  lobby: con partida en curso el botón está deshabilitado y la API responde 409.
  `POST /api/admin/points-apply { target: 'photos' | 'questions' }` → `{ changed }` (las que tenían otro valor).
- **Se congelan al empezar**: las preguntas guardan sus puntos en la copia de `item_sequence` y las fotos en
  `session.photo_points` (`{ photoId: puntos }`), en **todos** los modos, también en `photos` (que no guarda
  secuencia). Una foto subida con la partida en marcha se congela al subirla. Así, el valor que se ve antes de
  responder es siempre el que se concede, aunque se editen los puntos durante la partida.
- **En pantalla**: insignia «VALE N PUNTOS» en la TV (junto a la foto o encima de la pregunta) y en el móvil al
  votar o responder; el admin la ve junto al recuento. Al revelar, el móvil muestra los puntos reales concedidos y el
  ranking de la TV un «+N» por jugador con lo que ganó en esa ronda.
- **Modo rápido** (opcional, por partida): casilla *Modo rápido (más rápido = más puntos)* y *Ventana (s)* en el
  panel de inicio; `speedMode` (booleano) y `speedWindow` (entero de 5 a 120, por defecto 20) en
  `POST /api/game/start`; `speedWindow` sin `speedMode: true` se ignora; otros valores → 400. Se guarda en
  `session.speed_mode` / `speed_window`. Solo para aciertos, con el tiempo medido en el servidor:
  `t` = ms desde que el servidor empezó la ronda (`session.round_started_at`, persistido, se marca al empezar la
  partida y en cada *Siguiente*) hasta que llega la respuesta (`elapsed_ms` en `votes` / `question_votes`);
  `puntos = max(1, round(base × (1 − 0,5 × min(t, ventana) / ventana)))`, es decir, del 100 % al 50 %. Los fallos
  dan 0. La insignia dice «HASTA N PUNTOS». No hay temporizador: el admin sigue revelando y pasando de ronda.
- **Bloqueo de 1,5 s al empezar cada ronda** (móvil, fotos y preguntas): los botones de voto / respuesta salen
  atenuados y deshabilitados durante `ROUND_INPUT_LOCK_MS` (1500 ms, en `index.html`) y luego se activan con una
  transición; mientras tanto no aceptan toques ni clics. Evita que un toque pensado para la barra de reacciones
  (que desaparece al pasar de ronda) conteste sin querer. Se mide desde el inicio de la ronda en el servidor
  (`roundElapsedMs` en `state_update` y `/api/state`, solo en `playing`): si el móvil recarga o reconecta con la
  ronda ya empezada hace más de 1,5 s, los botones salen activos al momento; si hace menos, solo espera lo que
  falte. El bloqueo es igual para todos, así que el modo rápido no cambia: todos pierden los mismos 1,5 s de la
  ventana (el 100 % ya no es alcanzable al instante, pero el orden por rapidez se mantiene).
- Los puntos concedidos se guardan en `votes.points` / `question_votes.points` al revelar y se suman a la
  puntuación del jugador. `state_update` lleva `roundPoints` (base de la ronda), `speedMode`, `speedWindow` y,
  solo tras revelar, `roundAwards { playerId: puntos }`; `revealed` lleva también `roundPoints` y `roundAwards`;
  `vote_result.points` son los puntos reales del jugador. Nada de esto adelanta la respuesta correcta ni los
  puntos de otros antes de revelar.

## Arquitectura

```
  Jugadores (móvil) ─┐
  TV (navegador) ────┼──► reverse proxy (HTTPS) ──► contenedor Docker :3001
  Admin (navegador) ─┘                               Node.js · Express · Socket.io
                                                     ├─ /            index.html + tailwind.css
                                                     ├─ /api/*       API REST
                                                     ├─ /socket.io/* tiempo real (WebSocket)
                                                     ├─ /photos/*    ./photos  (bind mount)
                                                     ├─ /audio/*     ./audio   (bind mount, solo lectura)
                                                     └─ SQLite       ./data/quiz.db (bind mount, WAL)
```

- **Un único contenedor sirve todo**: frontend, API, WebSocket, fotos y audio. Delante basta un reverse
  proxy que termine HTTPS y reenvíe todo al puerto 3001 (incluido el upgrade a WebSocket de `/socket.io/`).
  No hace falta nginx ni ningún servidor web adicional en el host.
- **Frontend**: un solo `index.html` con Alpine.js. Los estilos son Tailwind **precompilado** en
  `tailwind.css` (sin CDN de Tailwind ni compilación en el navegador). Alpine, Socket.io client y la
  librería del QR se cargan de CDN.
- **Backend**: Node.js 20 + Express + Socket.io. **BD**: SQLite (better-sqlite3) en modo WAL. El estado de
  la partida y las puntuaciones están en la BD: sobreviven a un reinicio del contenedor.
- **Imágenes**: se suben por HTTP multipart y se sirven como estáticos. Por Socket.io solo viajan eventos
  ligeros (estado, autores, recuentos de votos). Los móviles de los jugadores **no descargan las fotos**
  (se ven en la TV).

## Requisitos

- Docker y Docker Compose (plugin `docker compose`).
- Un reverse proxy con HTTPS delante (cualquiera que soporte WebSocket).
- Probado en Debian 12 (LXC).

## Instalación

```bash
# 1. Docker (Debian)
apt update && apt install -y ca-certificates curl gnupg git
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/debian/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/debian $(. /etc/os-release && echo $VERSION_CODENAME) stable" > /etc/apt/sources.list.d/docker.list
apt update && apt install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin

# 2. Código (elige el directorio; en los ejemplos, <directorio-del-proyecto>)
git clone <url-del-repo> <directorio-del-proyecto>
cd <directorio-del-proyecto>
git checkout <rama>

# 3. Configuración
cp .env.example .env
nano .env                      # como mínimo, cambia ADMIN_PASSWORD
mkdir -p photos data audio

# 4. Arrancar
docker compose up -d --build
docker compose logs --tail 20  # debe salir "Photo Quiz server running on port 3001"
```

Después configura el reverse proxy para que `https://<tu-dominio>` apunte a `http://<IP_DEL_CONTENEDOR>:3001`
y entra en `https://<tu-dominio>/?view=admin` para configurar la **URL pública del juego** (Ajustes), que es
la que aparece en el QR de la TV. Debe ser `https://<tu-dominio>`, accesible desde los móviles.

### Reverse proxy: lo que necesita

- Reenviar **todas** las rutas al contenedor (`/`, `/api/`, `/socket.io/`, `/photos/`, `/audio/`, `/tailwind.css`).
- **WebSocket** en `/socket.io/` (cabeceras `Upgrade`/`Connection`). Socket.io envía un ping cada 25 s, así
  que cualquier idle timeout ≥ 60 s basta.
- **Tamaño de petición** ≥ unos MB por encima de `MAX_UPLOAD_MB` (p. ej. 16 MB) para las subidas.
- Enviar `X-Forwarded-For` con la IP real del cliente y **no** fiarse del que mande el propio cliente.
  Comprobación (con token de admin): `GET /api/admin/whoami` → `ip` debe ser la IP real del jugador, no la
  del proxy ni la de la red de Docker.

## Actualizar (despliegue)

Se despliega una **rama** (hoy `feature/preguntas`; `main` está muy por detrás y no se despliega). Haz antes la
copia de seguridad (ver [Comandos de gestión](#comandos-de-gestión)) y hazlo con la partida en lobby:

```bash
# en tu equipo
git push origin feature/preguntas
# en el servidor
cd <directorio-del-proyecto>
git fetch origin
git checkout <rama-o-commit>          # p. ej. origin/feature/preguntas
docker compose build && docker compose up -d
docker compose logs --tail 40      # sin errores y con "[Auto-purge] disabled" (si no la activaste)
```

El build es necesario: `server.js`, `index.html` y `tailwind.css` van dentro de la imagen. Las fotos, la BD
y los MP3 están en bind mounts y se conservan.

**Migraciones**: al arrancar, `server.js` añade las columnas que falten en `session` (`archived`, `theme`,
`auto_mode`, `auto_delay_s`, `auto_timeout_s`, `mode`, `item_sequence`) con `ALTER TABLE` dentro de try/catch,
y crea con `CREATE TABLE IF NOT EXISTS` las tablas `question_batches`, `questions`, `question_votes` y
`player_aliases`. Puntos y modo rápido añaden, solo si faltan (`PRAGMA table_info`), `points` (por defecto 3) a
`photos` y `questions`, `elapsed_ms` a `votes` y `question_votes`, y `speed_mode`, `speed_window`,
`round_started_at`, `photo_points`, `default_photo_points` y `default_question_points` (3) a `session`. Es seguro sobre una BD existente: no borra ni reescribe datos.

**Volver atrás** (mismo procedimiento, con la app en lobby tras *Resetear*): `git checkout 41e8d84` (preguntas
sin selección individual) o `git checkout review-evento` (82a5228, sin preguntas), y `docker compose build &&
docker compose up -d`. Las versiones anteriores ignoran las columnas y tablas nuevas; los lotes siguen en la BD
para cuando se vuelva a la versión actual.

## Configuración (`.env`)

| Variable | Por defecto | Qué hace |
|---|---|---|
| `ADMIN_PASSWORD` | `photoquiz` | Contraseña del panel admin. **Cámbiala.** El arranque avisa en el log si sigue la de por defecto. |
| `MAX_UPLOAD_MB` | `5` | Tamaño máximo por foto en MB. Por encima, el servidor responde `413` con JSON (`code: FILE_TOO_LARGE`) y el panel lo avisa antes de subir. Se expone en `/api/state` (`maxUploadMB`) para que el frontend use el mismo límite. Para cambiarlo: editar `.env` y `docker compose up -d` (sin rebuild). |
| `TRUST_PROXY` | `loopback, linklocal, uniquelocal` | Qué proxies se consideran de confianza para leer `X-Forwarded-For` (formato de Express `trust proxy`: rangos, IPs o nº de saltos). El valor por defecto confía en redes privadas, que es donde suelen estar el proxy y la red de Docker. |
| `ALLOWED_ORIGINS` | *(vacío = todos)* | Orígenes CORS permitidos para Socket.io, separados por comas. **Nota:** `docker-compose.yml` no la pasa al contenedor; si la necesitas, añádela a su sección `environment`. |
| `PORT`, `NODE_ENV` | `3001`, `production` | Fijadas en `docker-compose.yml` (valores de `.env` ignorados). En `production` los errores 500 no muestran detalles. |

Otras protecciones: el login de admin admite 5 intentos por minuto y por IP; los tokens de admin viven en
memoria (tras reiniciar el contenedor hay que volver a entrar).

## Uso

| Vista | URL |
|---|---|
| Selector de rol | `https://<tu-dominio>/` |
| Jugador | `https://<tu-dominio>/?view=player` |
| Pantalla TV | `https://<tu-dominio>/?view=tv` |
| Panel admin | `https://<tu-dominio>/?view=admin` |

### Panel admin

- **Juego**: modo de juego (solo fotos / fotos + preguntas / solo preguntas) y lotes a usar, crear/borrar autores, subir varias fotos a la vez por autor (con progreso y aviso por cada foto
  que falle o pase del límite), jugadores conectados, **fusionar jugadores duplicados**, controles
  (Empezar · Revelar · Siguiente · Terminar · Resetear), **interruptor manual/automático** con cuenta atrás,
  y ranking. Durante una partida no se pueden borrar fotos ni autores (hay que resetear antes).
- **Preguntas**: lotes de preguntas (crear, renombrar, borrar) y sus preguntas (añadir, editar, borrar).
  Al terminar: **Revelar siguiente puesto** / **Ver ranking completo** (podio) y **📸 Galería compartible**.
- **Estadísticas**: historial de partidas terminadas (se archiva al revelar el 1º del podio, o al resetear o
  borrar datos una partida con votos; nunca se duplica).
- **Ajustes**: URL pública del juego (QR), modo de avance y sus tiempos, **Diversión** (reacciones, efectos de
  sonido y su volumen), temática visual, estado de la música
  de la TV, purga automática (desactivada por defecto) y borrado manual (datos de juego, o todo incluido el
  historial).
- **Ayuda**: guía breve para llevar el evento (flujo, duplicados y cómo fusionarlos, modos de avance,
  temáticas y música, limpieza). Solo visible tras entrar como admin.

#### Ajustes del panel (se guardan en la BD)

| Ajuste | Valores | Por defecto | Notas |
|---|---|---|---|
| URL pública del juego | URL | *(vacía)* | Contenido del QR de la TV. Terminada en `?view=player`, lleva directo a poner el nombre. |
| Modo de avance | manual / automático | manual | También se cambia en caliente desde *Juego*. |
| Pausa tras revelar | 1–10 s | 3 s | Solo modo automático: tiempo entre revelar y pasar de foto. |
| Tiempo máximo por foto | 10–600 s | 60 s | Solo modo automático: red de seguridad; revela aunque falten votos. |
| Reacciones | sí / no | sí | Emojis de los móviles a la TV. En caliente. |
| Efectos de sonido | sí / no | sí | Solo en la TV. En caliente. |
| Volumen de los efectos | 0–100 % | 60 % | Independiente del de la música (que se ajusta en la TV). |
| Temática visual | ninguna / halloween / navidad | ninguna | Cosmética, en TV y móviles al instante. |
| Purga automática | días | desactivada | Nunca borra con una partida en curso. |

### Comportamiento en directo

- Los clientes reciben por WebSocket el estado completo, **incluida la lista de autores**: una TV o un
  móvil abiertos antes de que el admin cree los autores muestran botones y barras sin recargar.
- **Votos confirmados por el servidor**: el móvil muestra "Enviando voto…" y reintenta solo si la conexión
  falla; un voto repetido no cuenta dos veces y uno tardío (ya revelada la foto) se rechaza con aviso.
- **Reconexión**: si un móvil pierde la red ve "Reconectando…"; al volver recupera la foto actual, si ya
  votó y, si la foto ya se reveló, su resultado.
- El contador "X/Y votos recibidos" cuenta solo jugadores conectados (o que ya votaron).
- **Identidad del jugador**: el móvil guarda su `playerId` en `localStorage`. Al recargar, cerrar la pestaña,
  bloquear el móvil o perder la red, vuelve como el **mismo** jugador (nombre, votos y puntos). Si el
  almacenamiento está bloqueado (algún modo privado), el juego funciona igual pero sin recordarlo.
  **Límite:** no cubre cambiar de navegador o de dispositivo. El caso típico es escanear el QR con la app de la
  cámara (vista temporal que se cierra al cambiar de app) y volver por el navegador normal: entra un jugador
  nuevo con el mismo nombre. Se evita pidiendo que abran el enlace en su navegador habitual, y se arregla
  fusionando.
- **Fusionar duplicados** (*Juego* → «Fusionar jugadores duplicados», `POST /api/admin/players/merge`): eliges
  un destino y uno o varios a fusionar. Se suman puntos y votos. Si ambos votaron la misma foto queda un solo
  voto (el del destino, o si no, el del primer fusionado) y sus puntos no se duplican. Los fusionados
  desaparecen de la lista y del ranking; si su móvil vuelve con el id antiguo, entra como el destino.

### Modo de avance: manual o automático

- **Manual** (por defecto): el admin revela y pasa de foto.
- **Automático**: lo decide el servidor, igual para TV, admin y jugadores.
  - Revela en cuanto han votado **todos los jugadores conectados** (la misma noción que el contador de la
    TV). Si un jugador se desconecta y con eso ya votaron todos los demás, revela; se esperan 1,5 s para que
    una recarga no cuente como irse.
  - Tras la **pausa** pasa a la siguiente ronda (foto o pregunta); tras la última, al podio, que revela un
    puesto cada pausa (3º, 2º y 1º). El paso al ranking completo es manual.
  - **Anti-bloqueo**: si no votan todos, al cumplirse el **tiempo máximo por foto** revela igualmente. Sin
    nadie conectado no revela por votos; espera a ese tiempo máximo.
  - **El admin siempre puede intervenir**: Revelar, Siguiente y Terminar se adelantan a la cuenta atrás, y el
    automático continúa desde ahí sin duplicar nada.
  - Hay un único temporizador pendiente, ligado a la foto y fase. Lo cancelan las acciones manuales, el cambio
    de modo, terminar, resetear y borrar. Tras reiniciar el servidor, el modo automático se reanuda.
- La TV muestra «Siguiente foto en N s» / «Podio en N s» / «Siguiente puesto en N s»; el admin ve también el
  tiempo máximo.
  El estado (`state_update`, `/api/state`) incluye `autoMode`, `autoDelay`, `autoTimeout` y `autoPending`.

### Ayuda para los jugadores

- La pantalla de inicio destaca **Jugar** como acción principal; TV y Admin quedan como accesos secundarios.
- Antes de entrar se pide el nombre con una indicación clara y un botón **Entrar** grande.
- Mientras esperan a que empiece, el móvil muestra cómo se juega con un texto genérico (en el lobby aún no se
  sabe el modo): en cada ronda, una foto o una pregunta en la TV; si es foto, quién la hizo; si es pregunta, la
  respuesta correcta; cada ronda muestra cuántos puntos vale. La portada dice «Fotos y preguntas». Al
  empezar la partida da paso a los botones de voto o de respuesta, con su texto y su estado («Votando» o
  «Respondiendo») según la ronda.
- La **TV muestra las instrucciones en el lobby**: junto al QR, un bloque «Cómo se juega» con las mismas líneas
  que el móvil (una sola fuente, `howToPlay()` en `index.html`), más «Tras cada ronda puedes enviar reacciones a
  la pantalla» (solo con Reacciones activadas) y «Acierta seguido para encender tu racha». Cabe sin scroll en
  1920x1080 y 1366x768 con una lista de unos 20 jugadores (en pantallas bajas, QR y texto algo más compactos).
  Desaparece al empezar la partida.
- En la espera y durante la partida, bajo «Jugando como», un recordatorio: «No cierres esta página ni cambies
  de app para no perder tu sitio». Al volver de otra app tras más de 1 s, aviso efímero «¡De nuevo aquí!».

## Podio y diversión

Regla común: **nada de esto adelanta respuestas, autores ni el ranking final**, ni por sockets ni por
`GET /api/state`.

### Podio final paso a paso

- Desde la **revelación de la última ronda** hasta que sale el 1º, el servidor no envía puntuaciones a nadie:
  `players_update` y `/api/state` (también con token de admin) llevan los jugadores **sin `score`**, ordenados
  por nombre, y `scoresHidden: true`; el evento `revealed` de esa ronda va con `ranking: null`. Cada jugador
  sigue recibiendo su propio resultado de la ronda (`vote_result`). El historial tampoco se escribe hasta
  entonces (lo vería el admin en *Estadísticas*).
- Al terminar (`POST /api/game/finish`), `game_finished` va **sin ranking** y la TV muestra un podio con «?».
- `POST /api/game/podium` avanza un paso: emite `podium_drumroll { step, total, place }` (sin jugadores) y a
  los 1,5 s guarda el paso y emite `podium_step { step, total, place, group }` con **solo** ese escalón. Un
  clic durante el redoble se ignora (además del bloqueo de 800 ms del botón). Tras el 1º, otro paso muestra
  el ranking completo; después, 400.
- Escalones = los 3 primeros **puestos distintos**: los empatados comparten escalón y se revelan juntos; con
  menos de 3 puestos distintos hay menos escalones. Los puestos son «densos» (1º, 2º, 3º por escalón), también
  en el resumen del móvil y en las medallas del ranking final.
- **Desempate por rapidez** (ajuste, activado por defecto): a igualdad de puntos va delante quien tenga menor
  **tiempo medio de respuesta en sus aciertos** (`elapsed_ms` de `votes` y `question_votes`, fotos y preguntas,
  solo de las rondas reveladas); quien no tenga aciertos va detrás; si también empatan en tiempo (ms redondeados)
  comparten puesto. Un único cálculo en el servidor (`rankedPlayers()` en `server.js`) da el orden y el puesto
  (`place`) y marca `tiebreak: true` en quien tiene los mismos puntos que alguien de otro puesto. Lo usan el
  ranking final y sus medallas, el podio (`group.tiebreak`), «Has quedado Nº» y el resumen (`final_result`), el
  historial (`game_history_players.position` = puesto denso, `tiebreak`) y la galería. En el podio y el ranking
  final se muestra la nota «desempate por rapidez». Desactivado: solo puntos, como antes. Las reglas sin
  spoilers no cambian: mientras las puntuaciones están ocultas, los jugadores van sin `score`, `place` ni
  `tiebreak`, por orden alfabético.
- Persistido en `session.podium_step` (0 = nada revelado; `total + 1` = ranking completo) y
  `session.played_items` (rondas jugadas). El estado (`state_update`, `/api/state`) incluye
  `podium { step, total, revealed, done, ranking, pending }`, con `revealed` = solo los escalones ya
  revelados: TV, admin y móviles que recargan retoman el mismo paso. Si el servidor se reinicia durante un
  redoble, ese paso no cuenta y se vuelve a pulsar.
- Móvil: «Has quedado Nº» al revelarse su escalón; a todos, al salir el 1º, `final_result` (solo a sus
  propios sockets, y al reconectar) con su **resumen**.
- Automático: un puesto cada *pausa* (3º → 2º → 1º); el admin puede adelantarlos. El ranking completo es manual.

### Resumen post-partida

Al revelarse el 1º, cada móvil muestra su puesto, puntos, aciertos sobre las rondas jugadas, racha máxima y
aciertos en fotos y en preguntas por separado (`final_result`). Solo datos propios.

### Racha

Aciertos consecutivos en rondas de foto y de pregunta; un fallo o no responder la corta. Se **calcula en el
servidor desde las respuestas guardadas** de las rondas ya reveladas (no hay contador aparte): aguanta
reconexiones, recargas y fusiones (las respuestas movidas cuentan para el destino) y solo cambia al revelar.
Se envía como `streaks { playerId: n }` (n ≥ 2) y se pinta «🔥 N» junto al nombre en los rankings de la TV y del
móvil; el móvil anima la llegada a 3. No da puntos.

### Reacciones

- En el móvil, la línea «Envía una reacción a la pantalla» y una barra de emojis, visibles solo con la ronda
  revelada y durante el podio y el ranking (`state` `revealed` o `finished`); ocultas mientras se vota o se
  responde. Emojis (`REACTIONS_BASE` / `REACTIONS_THEME` en `server.js`):

  | Temática  | Emojis                                  |
  |-----------|-----------------------------------------|
  | Siempre   | 😂 😮 😍 👏 🙈 📸 😭 🤦                   |
  | Navidad   | los fijos + 🎄 🎅 🎁 ⛄                   |
  | Halloween | los fijos + 🎃 👻 🦇 🕷️                   |
  | Ninguna   | solo los fijos                          |

  Seis por fila (dos filas: 8 fijos + 4 de la temática, o 6 + 2 sin temática), botones de 48 px, sin scroll
  horizontal en móvil (iPhone 13, Pixel 7).
  Al cambiar la temática en Ajustes la barra se actualiza sin recargar (va en `reactions.emojis` del estado).
- Socket `reaction { emoji }`: el servidor exige jugador unido, emoji de la lista (fijos + los de la temática activa; uno de otra temática se descarta), fase permitida y Reacciones
  activadas, y limita a **1 cada 1,5 s por jugador** y **10 por segundo** en total. Lo demás se descarta sin
  respuesta. No se guarda nada. Solo la TV (sala `tv`, `tv_join`) recibe `reaction { emoji, name }`.
- La TV hace subir el emoji por los **bordes laterales** con el nombre pequeño (texto, nunca HTML) y lo
  desvanece en ~3 s.

### Efectos de sonido (TV)

- Sintetizados con **Web Audio** en `index.html` (`PQSfx`), sin ficheros: inicio de ronda, revelación,
  reordenación del ranking, redoble antes de cada paso del podio y fanfarria en el 1º. Tic-tac en los últimos
  5 s **solo en automático** (el único modo con límite de tiempo real). Con Navidad, cascabeles en la
  revelación y la fanfarria.
- La música de la temática baja al 30 % de su volumen mientras suena un efecto y vuelve exactamente al volumen
  configurado al acabar el último (con efectos solapados, el duck dura hasta el final del más largo).
- Solo suenan en la TV; móviles y admin nunca crean audio. Un clic o tecla en cualquier parte de la TV
  desbloquea a la vez los efectos y la música (sin pulsar el botón de música); si el navegador lo bloquea, no
  suena y no falla nada. Con la reproducción automática permitida, suenan al cargar sin ningún clic.
- Mientras el audio esté bloqueado (AudioContext suspendido o `play()` de la música rechazado), la TV muestra
  arriba a la derecha **🔇 Sonido bloqueado: haz clic en la pantalla** (en las rondas, a la izquierda del contador
  de ronda; nunca sobre el título del lobby, la foto ni la pregunta), que desaparece solo al desbloquearse.
  No sale si los efectos están desactivados y no hay música, ni en móviles ni en admin.
- **Reproducción automática sin clic** en el navegador de la TV:
  - Firefox: candado de la barra de direcciones → *Permisos* → *Reproducción automática* → *Permitir audio y
    vídeo* para el sitio (o `about:preferences#privacy` → *Reproducción automática* → excepciones).
  - Chrome/Chromium: arrancarlo con `--autoplay-policy=no-user-gesture-required` (p. ej. en el kiosco).

### Ajustes de diversión

`POST /api/admin/fx { reactions?: boolean, sfx?: boolean, sfxVolume?: 0..100 }` (400 si no son válidos). Se
aplican en caliente: el estado lleva `reactions { enabled, open, emojis }` y `sfx { enabled, volume }`.

`POST /api/admin/tiebreak { enabled: boolean }` (*Ajustes → Desempate*): desempate por rapidez; 400 si no es
booleano, 409 con la partida terminada (resultados en pantalla; se cambia tras reiniciar). Se guarda en
`session.speed_tiebreak` (por defecto 1) y sobrevive a reset y a «Borrar datos». El estado lleva `tiebreak`.

### Galería compartible

- Tras el podio, *Juego → 📸 Galería compartible → Crear enlace de galería* (`POST /api/admin/gallery`; 409 si
  la partida no ha terminado, si falta revelar el podio o si no tiene fotos). Token aleatorio de 192 bits,
  caduca a los **7 días**; se puede **revocar** (`DELETE /api/admin/gallery/:token`). El panel lista los
  enlaces activos (`GET /api/admin/gallery`) con botón *Copiar* y su caducidad.
- `/galeria/<token>`: página de solo lectura con las fotos jugadas en la partida, su autor, sus puntos y el
  podio (top 3, empates incluidos). Sin preguntas ni respuestas ni lista completa de jugadores; `noindex`
  (cabecera `X-Robots-Tag` y meta), `no-referrer`, `no-store`.
- Token inventado, mal formado, revocado o caducado, o galería cuyas fotos ya no existen: el mismo 404
  «Galería no disponible».
- Al crear el enlace se guarda una instantánea (foto, autor, puntos, podio) en `gallery_links`; las **fotos se
  leen en vivo** de `photos/`. Qué pasa con `photos/` en cada flujo:
  - **Resetear**: no toca `photos/` ni la tabla `photos`. La galería sigue funcionando (con la instantánea).
  - **Borrar datos** / **Borrar TODO** y **purga automática** (`purgeAllData`): borran todos los ficheros de
    `photos/` y las filas de `photos`, y además los enlaces de galería: «Galería no disponible».
  - **Borrar una foto o un autor** (solo en lobby): borra sus ficheros; la galería deja de mostrarlas y, si no
    queda ninguna, «Galería no disponible».

## Temática visual y música de la TV

- **Temática** (Admin → Ajustes → *Temática visual*): `Ninguna` (por defecto), `🎃 Halloween`, `🎄 Navidad`.
  Cambia colores, fondos y títulos de la TV, los móviles y el panel admin. Se aplica al instante, sin recargar.
  Es puramente estética: no toca el juego. `Ninguna` es el aspecto original (sin ninguna regla aplicada).
  - **Halloween**: noche morada casi negra, acento naranja calabaza, títulos con tipografía terrorífica.
    En la TV, murciélagos cruzando la parte alta.
  - **Navidad**: crema, rojo, verde abeto y dorado. Móvil claro con cabecera roja; TV en verde abeto con
    guirnalda de luces. En la TV, nieve cayendo.
  - Las animaciones son **solo de la TV** (un único canvas; no corren fuera de su tema y se desactivan si el
    sistema pide reducir el movimiento). Móviles y admin solo cambian de color, sin animaciones.
  - Las tipografías de los títulos se cargan de Google Fonts sin bloquear la página; si no llegan, se usa la
    fuente de reserva.
- **Música (solo en la TV; los móviles nunca reproducen audio)**: deja los MP3 en la carpeta `audio/` del
  proyecto (montada en el contenedor como `/app/audio`, solo lectura). No se versionan (`.gitignore`) y no
  hace falta rebuild ni reinicio.

  | Temática  | Fichero preferido      | Si no existe          |
  |-----------|------------------------|-----------------------|
  | Ninguna   | `audio/ambient.mp3`    | sin música            |
  | Halloween | `audio/halloween.mp3`  | `audio/ambient.mp3`   |
  | Navidad   | `audio/navidad.mp3`    | `audio/ambient.mp3`   |

  `ambient.mp3` es el **fallback común**: con solo ese fichero hay música en las tres temáticas.
  La música está **activada por defecto** en la TV: suena al cargar si el navegador lo permite y, si no, con el
  primer clic en cualquier parte de la TV (el mismo clic desbloquea los efectos). El botón de arriba a la
  izquierda solo **silencia** (🔊 Silenciar música) o **reactiva** (🔇 Activar música); el silencio se recuerda
  en ese navegador (`localStorage`, `pq_musicMuted`). Control de volumen al lado (empieza al 30 %). La pista suena en bucle y cambia sola al cambiar de temática. Si no hay ningún
  fichero aplicable, la TV muestra *🎵 Sin música* y no hace ninguna petición. Los MP3 se sirven por
  rangos (la TV no descarga el fichero entero antes de sonar).
- **Sin huecos de silencio**: el servidor analiza cada pista con `ffmpeg` (`silencedetect`, -40 dB, ≥ 1 s; en
  segundo plano al arrancar o al cambiar el fichero, ~2 s por hora de audio, en memoria) y la TV salta esos tramos
  (`GET /api/music-gaps/:file`): nunca hay más de ~0,5 s de silencio. Un silencio que llega al final de la pista
  vuelve al principio sin hueco. Si la música se para sola (sin silenciarla), se vuelve a arrancar. Sin `ffmpeg`
  (fuera de Docker) la música suena igual, solo sin saltos. Motivo: `navidad.mp3` tiene un tramo de 2 min 6 s de
  silencio (16:47–18:54) y huecos de 2–6 s entre canciones; `ambient.mp3`, de 5 s.

## Estilos (Tailwind precompilado)

`tailwind.css` (Tailwind v3.4.17, ~21 KB, ~4 KB gzip) se genera a partir de `index.html` y **se commitea**:
no hay paso de build en el despliegue. Si añades o cambias clases en `index.html`:

```bash
npm install          # una vez (tailwindcss es devDependency; no entra en la imagen)
npm run build:css    # regenera tailwind.css
git add tailwind.css # y commitea
```

Las clases deben aparecer escritas completas en `index.html` (también dentro de `:class`); si se construyen
concatenando strings, no se generarán.

## Comandos de gestión

```bash
cd <directorio-del-proyecto>

docker compose up -d                 # arrancar
docker compose down                  # parar
docker compose restart               # reiniciar (el estado de la partida se conserva en la BD)
docker compose logs -f               # logs en tiempo real
docker compose ps                    # estado del contenedor
docker compose up -d --build         # reconstruir tras actualizar el código

# Copia de seguridad de la BD (mejor con la app en lobby)
cp -a data data.bak-$(date +%F)
```

La BD está en modo WAL: `quiz.db`, `quiz.db-wal` y `quiz.db-shm` van **siempre juntos** (copiar solo `quiz.db`
puede perder los últimos cambios). `cp -a data …` copia los tres; para restaurar, para el contenedor, devuelve
los tres ficheros a `data/` y arranca. Las fotos están aparte, en `photos/`.

Para empezar de cero usa el panel admin (**Ajustes → Borrar datos** o **Borrar TODO**), que borra fotos y
datos de forma consistente **y conserva los lotes de preguntas**. *Resetear* tampoco los toca.

Como último recurso, con el contenedor parado:
`docker compose down && rm -f data/quiz.db* && rm -f photos/* && docker compose up -d`.
**Ojo: esto borra también los lotes de preguntas** (viven en `quiz.db`). Para conservarlos, usa el panel en lugar
de borrar la BD, o haz antes la copia de seguridad (`cp -a data data.bak-$(date +%F)`) y restaura esa copia si
los necesitas.

## Solución de problemas

- **El contenedor no arranca**: `docker compose logs --tail 50`. Comprueba que `photos/` y `data/` son
  escribibles por el usuario del contenedor (uid 1000): `chown -R 1000:1000 photos data`.
- **Socket.io no conecta / se queda en "Reconectando…"**: el reverse proxy debe permitir el upgrade a
  WebSocket en `/socket.io/`. Comprueba también `docker compose ps`.
- **El QR no aparece**: configura la URL pública en Ajustes; debe ser accesible desde los móviles.
- **Una foto no sube**: el panel indica el motivo. Si es por tamaño, reduce la foto o sube `MAX_UPLOAD_MB`
  (y el límite del proxy).
- **No suena la música**: revisa en Ajustes el estado de la música; el fichero debe estar en `audio/` con el
  nombre exacto; en la TV, haz clic en la pantalla y comprueba que no está silenciada (*🔇 Activar música*).
- **La purga automática**: si la activas en Ajustes, el arranque lo anuncia en el log y nunca borra con una
  partida en curso.

## Pruebas

Scripts de ensayo y carga para desarrollo. Se ejecutan con Node **desde fuera del contenedor** (`npm install`
en el repo; Playwright para los de navegador) contra una instancia **de pruebas**: escriben y, algunos, borran
datos. Nunca contra producción salvo una QA planificada. Ver la cabecera de cada script.

| Script | Qué prueba | Uso |
|---|---|---|
| `test-load.js` | Carga por Socket.io; responde rondas de foto y de pregunta | ver abajo |
| `rehearsal.js` | Ensayo de partida completa por API/sockets | `ADMIN_PASSWORD=xxx node rehearsal.js <URL> [--photos N …]` |
| `rehearsal-browser.js` | Ensayo en navegador real (Playwright) | `ADMIN_PASSWORD=xxx node rehearsal-browser.js <URL> […]` |
| `test-auto-advance.js` | Modo automático (solo local; crea y borra datos) | `ADMIN_PASSWORD=xxx node test-auto-advance.js http://localhost:3001` |
| `test-client-state.js` | El `app()` real de `index.html` en Node (solo local) | `ADMIN_PASSWORD=xxx node test-client-state.js http://localhost:3001` |
| `test-identity-merge.js` | Identidad persistente y fusión de jugadores (Playwright, BD aislada) | ver cabecera |
| `test-points-defaults.js` | Puntos por defecto, «Aplicar a todas», 400/409 y que sobreviven a reset y Borrar datos (solo local) | `ADMIN_PASSWORD=xxx node test-points-defaults.js http://localhost:3001` |
| `test-upload-limit.js` | Límite `MAX_UPLOAD_MB` y 413 (solo local) | `ADMIN_PASSWORD=xxx node test-upload-limit.js http://localhost:3001` |
| `test-fun.js` | Podio sin fugas (empates, < 3 jugadores, reconexiones, doble clic), racha (con fusión), resumen, reacciones (fase, lista, límites) y galería (válida, revocada, caducada, inventada, sin fotos). Sockets/API, servidor vacío, BD aislada | `ADMIN_PASSWORD=xxx DB=./data/quiz.db node test-fun.js http://localhost:3001` |
| `test-player-texts-browser.js` | Chrome (Playwright): textos del móvil en portada y lobby (genéricos) y en partida de fotos, preguntas y mixta (texto y estado de cada ronda); cero errores de JS | `ADMIN_PASSWORD=xxx node test-player-texts-browser.js http://localhost:3001 [--shots DIR]` |
| `test-tv-music-browser.js` | Chrome (Playwright) con autoplay bloqueado y permitido (y Firefox si está instalado en Playwright): un clic en la pantalla arranca música y efectos y quita el aviso; silencio recordado tras recargar; con autoplay, suena sin clic; cero errores de JS. Necesita una pista en `audio/` del servidor | `ADMIN_PASSWORD=xxx node test-tv-music-browser.js http://localhost:3001 [--shots DIR] [--no-firefox]` |
| `test-tv-lobby-browser.js` | Chrome (Playwright): «Cómo se juega» en el lobby de la TV con las 3 temáticas a 1920x1080 y 1366x768 y 21 jugadores (bloque, QR de tamaño suficiente, lista visible, sin scroll, contraste), misma fuente que el móvil, línea de reacciones según Ajustes, desaparece al empezar; cero errores de JS | `ADMIN_PASSWORD=xxx node test-tv-lobby-browser.js http://localhost:3001 [--shots DIR]` |
| `test-tiebreak.js` | Desempate por rapidez: 3 jugadores empatados a puntos con distinto tiempo quedan 1º, 2º y 3º (podio, ranking final, `final_result`, historial y galería, con nota); sin aciertos, detrás y compartiendo; empate total de tiempos comparte puesto; desactivado = comportamiento anterior; sin filtraciones antes de cada paso del podio; ajuste 400/409 y sobrevive a reset y «Borrar datos» (servidor vacío, solo local) | `ADMIN_PASSWORD=xxx DB=./data/quiz.db node test-tiebreak.js http://localhost:3001` |
| `test-round-lock-browser.js` | Chrome (Playwright, Pixel 7 táctil), partida mixta: justo al pasar de ronda un toque donde estaba la barra de reacciones (sobre un botón de voto) y otro sobre un botón no registran respuesta; botones atenuados y deshabilitados; pasados 1,5 s sí; recarga a mitad de ronda: activos al momento; recarga justo al empezar: bloqueados hasta 1,5 s desde el inicio de la ronda; cero errores de JS. Servidor vacío, lote `TEST-LOCK`, hace «Borrar datos» (solo local) | `ADMIN_PASSWORD=xxx node test-round-lock-browser.js http://localhost:3001 [--shots DIR]` |
| `test-tv-music-gaps-browser.js` | Chrome (Playwright), pista sintética generada con ffmpeg (tono, 6 s de silencio, tono, 3 s de silencio final): nunca más de 1 s de silencio, el bucle vuelve a empezar, tras efectos solapados el volumen vuelve exactamente al configurado; cero errores de JS. Temática «ninguna» y sin `audio/ambient.mp3` propio (solo local) | `ADMIN_PASSWORD=xxx node test-tv-music-gaps-browser.js http://localhost:3001` |
| `test-tv-audio-browser.js` | Chrome (Playwright): aviso «Sonido bloqueado» en la TV sin interacción (sin tapar foto ni pregunta), desaparece tras un clic, no sale con efectos desactivados y sin música ni con autoplay permitido; nunca en móvil/admin; cero errores de JS | `ADMIN_PASSWORD=xxx node test-tv-audio-browser.js http://localhost:3001 [--shots DIR]` |
| `test-fun-browser.js` | Lo mismo en Chrome (Playwright) con capturas: podio en TV/admin/móvil, reacciones, racha, resumen, galería, interruptores en caliente y Web Audio; cero errores de JS | `ADMIN_PASSWORD=xxx node test-fun-browser.js http://localhost:3001 [--shots DIR]` |
| `simulate.sh` + `sim-players.js` | 20 autores, 20 fotos, 20 jugadores, partida entera | `BASE=http://localhost:3001 ADMIN_PASSWORD=xxx ./simulate.sh` |

`test-load.js` funciona en los tres modos. Con `ADMIN_PASSWORD` y un modo, empieza y juega la partida entera él
solo, revela el podio (comprobando que `/api/state` no publica puntuaciones antes del 1º) y comprueba los puntos
de cada respuesta y la puntuación final de cada jugador. Si no hay lotes, crea el
lote `test-load`. Con `points` pone puntos distintos a cada ronda (y comprueba los 400 y que editar durante la
partida no la cambia; al final los restaura); con `speed[=N]` juega en modo rápido y comprueba que cada acierto
vale entre base/2 y base, que uno más tardío nunca vale más y que los fallos dan 0:

```bash
ADMIN_PASSWORD=xxx node test-load.js http://localhost:3001 30 photos       # o mixed / questions
ADMIN_PASSWORD=xxx node test-load.js http://localhost:3001 30 mixed-select # preguntas sueltas + límite
ADMIN_PASSWORD=xxx node test-load.js http://localhost:3001 14 mixed points   # puntos 1/3/5/10 por ronda
ADMIN_PASSWORD=xxx node test-load.js http://localhost:3001 14 mixed speed=6  # modo rápido, ventana 6 s
node test-load.js http://localhost:3001 30                                 # espera a que el admin juegue
```

Contra un dominio con CrowdSec delante, usa siempre un `User-Agent` identificable: los clientes sin él
disparan alertas.

## Producción (photo-quiz.cmos486.es)

- **Dónde**: LXC 139 del Proxmox (192.168.3.141), en `/root/photo-quiz`, Docker Compose. Desplegado
  `feature/preguntas` @ `fb481fa` (2026-12-19: música de la TV sin silencios (salta los tramos detectados con
  ffmpeg, incluido el de 126 s de `navidad.mp3`), reacciones 😭 🤦, bloqueo de 1,5 s de los botones al empezar
  ronda y desempate por rapidez; humo en producción correcto por la URL pública con el lote `TEST-SMOKE`: partida
  mixta de 8 rondas con 3 jugadores, dos empatados a 28 puntos quedan 1º y 2º con «desempate por rapidez» en el
  podio y el ranking, 😭 y 🤦 llegan a la TV, toques durante el bloqueo sin respuesta, música sonando toda la
  partida con 400 ms de silencio como máximo cruzando el tramo de 16:47, cero errores de JS y de log; limpieza
  verificada: jugadores, autores, fotos, lotes reales, historial y ajustes idénticos a antes). Rollback:
  `ba11b64` (copias `data.bak-2026-12-19` y `data/quiz.db*.bak13`). El repo del LXC solo va por detrás de
  `origin` en documentación.
- **Ruta de red**: cliente → Caddy + CrowdSec (LXC 147, contenedores `argos-prod-caddy` y
  `argos-prod-crowdsec`, AppSec/WAF activo) → contenedor :3001. No hay Cloudflare ni Zoraxy (LXC 130, parado) en
  el camino. Sin hairpin NAT: desde la LAN el dominio solo funciona porque el DNS local lo resuelve a la IP de
  Caddy (192.168.3.167). Efectos del WAF: bloquea con 403 peticiones con HTML tipo `<img onerror>` (p. ej. al
  guardar una pregunta) y rutas como `/.env`, `/.git/config` o `..%2f`; los clientes sin `User-Agent` generan
  alertas.
- **Lotes base**: 4 lotes reales (Historia de la fotografía, Técnica y cámara, Fotógrafos famosos, Cultura y
  curiosidades; 14 preguntas cada uno) cargados con un script externo desde un JSON (`text`, `options`,
  `correct_index`) vía la API de admin. No están en el repo: si se pierde `quiz.db`, restaura la copia de
  seguridad o vuelve a crearlos desde ese JSON.
- `MAX_UPLOAD_MB` no está en el `.env` de producción (vale 5).

### Resultados de QA (2026-12-08, commit 97822d5)

Batería completa contra producción por la URL pública (DNS local), ventana 11:46–11:53 UTC: partida mixta de
14 fotos + 14 preguntas con 14 jugadores (11 sockets + iPhone 13, Pixel 7 y móvil 3G emulados en Chromium),
más modos `photos` y `questions`, CRUD de lotes, validaciones, subidas, exposición y usuarios torpes (recargas,
cortes de red, móvil congelado, doble toque, entradas tardías y datos inválidos). Limpieza verificada: estado,
tablas y hash de los lotes reales idénticos antes y después; 0 reinicios.

**Veredicto: apta para el evento.** Ninguna fuga de respuestas ni de `author_id`, 0 puntuaciones erróneas,
ningún punto perdido al reconectar.

Métricas: 608/608 acks de socket (p50 6 ms, p95 11 ms, máx. 16 ms); 79/79 acks en navegador (p50 79 ms); móvil
3G, clic→confirmación máx. 86 ms; solo WebSocket, 0 desconexiones no provocadas; CPU del contenedor media 1,9 %,
pico 12,4 %; RAM media 25 MiB, pico 49 MiB; hasta 57 conexiones TCP; subida de fotos de 2,5–3,5 MB en
0,27–0,36 s.

| ID | Severidad | Hallazgo |
|---|---|---|
| D11 | media | Doble clic real en *Revelar* (120 ms) pulsa también *Siguiente*, que aparece en el mismo sitio: la ronda pasa a la siguiente sin mostrar la revelación. **Corregido en `2953796`** (botones bloqueados 800 ms; desplegado en producción con `8b2a000`). |
| E1 | media | Una subida de 0 bytes acaba en 502 de Caddy tras 6 s (sin reinicio); **corregido en `ccebace`** (400 `EMPTY_FILE`; desplegado en producción con `8b2a000`). Un texto renombrado a `.jpg` se acepta (solo se mira la extensión). |
| A3 | menor | Recorte silencioso de texto y opciones; nombres de lote repetidos; HTML con `onerror` lo bloquea el WAF (403, el panel dice «Error al guardar»). |
| E2 | menor | JSON malformado y cuerpos > 1 MB devuelven 500 (deberían ser 400/413); `/api/nope` sirve la SPA; `X-Powered-By: Express`, sin HSTS ni CSP. |
| — | obs. | Un panel admin abierto antes de subir fotos muestra «0 fotos» hasta recargar. |

### Límites conocidos

- Dos jugadores con el mismo nombre salen dos veces en el ranking; se pueden **fusionar** desde el panel.
- Un corte sucio (móvil sin red o congelado) tarda entre 20 y 35 s en detectarse (ping 25 s + timeout 20 s): mientras,
  el jugador cuenta como conectado y el «X/Y» lo incluye (p. ej. 23/24).
- Controles de texto (`\u0000`, tabuladores) en el nombre se guardan tal cual.

### Checklist antes del evento

1. Copia de seguridad de `data/` (los tres ficheros de la BD) y de `photos/`.
2. `docker compose ps` sano y `docker compose logs --tail 40` sin errores.
3. Panel admin: autores y fotos cargados (recargar la página tras subir), URL pública correcta en Ajustes, QR
   visible en la TV.
4. Lotes de preguntas presentes (4 base); en *Juego*, elegir modo, preguntas y *Igualar a fotos* si es mixto.
   Revisar los puntos de fotos y preguntas y decidir si se juega en modo rápido.
5. Partida de prueba con 2 móviles y *Resetear* (los lotes se conservan).
6. Quien lleve el admin: **un solo clic** en *Revelar* y *Siguiente*.
7. Pedir a los jugadores un nombre único; fusionar duplicados si aparecen.
