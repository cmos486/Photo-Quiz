# CLAUDE.md

Photo Quiz: juego en tiempo real para eventos (adivinar el autor de cada foto + preguntas tipo Kahoot).
Documentación completa en `README.md`.

## Estructura

- `server.js`: todo el backend (Express + Socket.io + better-sqlite3 en WAL). Migraciones al arrancar
  (`ALTER TABLE` en try/catch + `CREATE TABLE IF NOT EXISTS`); deben seguir siendo seguras sobre una BD existente.
- `index.html`: todo el frontend (Alpine.js), vistas `?view=player|tv|admin`.
- `tailwind.css`: Tailwind precompilado; regenerarlo si se añaden clases (ver README, *Estilos*).
- `data/quiz.db*` (BD), `photos/`, `audio/`: bind mounts, no van en git.
- `test-*.js`, `rehearsal*.js`, `simulate.sh`, `sim-players.js`: pruebas que escriben datos; solo contra
  instancias locales o de pruebas.

## Comandos

```bash
npm install
ADMIN_PASSWORD=xxx PORT=3999 node server.js          # local (usa ./data y ./photos)
ADMIN_PASSWORD=xxx node test-load.js http://localhost:3999 14 mixed   # photos | mixed | questions | mixed-select
docker compose build && docker compose up -d         # en el servidor
```

## Reglas

- **No tocar producción sin que se pida explícitamente** (LXC 139 en Proxmox 192.168.3.141,
  `/root/photo-quiz`, https://photo-quiz.cmos486.es). Nada de deploys, resets ni escrituras por iniciativa propia.
- Se despliega la rama `feature/preguntas`; `main` está muy por detrás: no tocar `main` ni hacer rebase.
- Deploy: push de la rama → en el servidor `git fetch` + `git checkout` + `docker compose build && up -d`,
  con la partida en lobby y tras copia de seguridad. Rollback: `41e8d84` o `review-evento`.
- Backup: `quiz.db`, `quiz.db-wal` y `quiz.db-shm` siempre juntos (`cp -a data data.bak-$(date +%F)`).
- Los 4 lotes de preguntas reales de producción no se editan ni se borran; para pruebas, lotes `TEST-*`.
- Nunca imprimir ni commitear `ADMIN_PASSWORD`, tokens ni `.env`.
- Nunca filtrar respuestas (`correctIndex`, `author_id`) antes de revelar, ni por sockets ni por
  `GET /api/state`. Todo `/api/admin/*` y las rutas de juego/subida requieren token de admin.
- Clientes de prueba contra el dominio: `User-Agent` identificable (CrowdSec); no saltarse Caddy/CrowdSec.

## Convenciones

- Textos de la UI y mensajes de error en español; comentarios de código en inglés.
- Commits pequeños en `feature/preguntas`, mensaje en inglés con prefijo de área (`Questions:`, `Fix:`, `Themes:`).
- Cambios de comportamiento: actualizar `README.md` y `CHANGELOG.md`.
