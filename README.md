<div align="center">

<img src=".github/banner.jpg" alt="La entrenadora, la fisio y el nutricionista corriendo en una pista, conectados por hilos verdes" width="100%">

# Strands Agents desde cero

**Tu propia entrenadora de running con IA, en TypeScript, conectada a tu reloj COROS.**

[![Strands Agents](https://img.shields.io/badge/Strands_Agents-SDK-22c55e?style=for-the-badge)](https://strandsagents.com)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Node.js](https://img.shields.io/badge/Node.js-24+-5FA04E?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![MCP](https://img.shields.io/badge/MCP-COROS-111111?style=for-the-badge)](https://modelcontextprotocol.io)

</div>

## Personal chat and settings

Open `http://localhost:4321/` for personal chat and `/settings` to edit the main
prompt, subagents, and their tool assignments. Personal chat uses the local
llama-server at `127.0.0.1:8080/v1`, with no MCP endpoints or COROS dependency
by default. Saving settings starts a fresh personal conversation.

The web server listens only on `127.0.0.1:4321` by default (`HOST=127.0.0.1`).
To allow other devices on the same local network, start it with `pnpm dev:lan`
(equivalent to `HOST=0.0.0.0 pnpm dev`) and open
`http://<Moto-G54-LAN-IP>:4321/` from those devices. Private IPv4 hosts are
accepted dynamically, so a new DHCP address needs no code change. Extra exact
hostnames (including port, e.g. `moto.local:4321`) can be listed in the
comma-separated `ALLOWED_HOSTS` variable. POST requests still require an exact
same-origin `Origin`. `llama-server` stays on `127.0.0.1:8080/v1` and is called
only by the backend. Web routes, settings, APIs, SSE and static UI assets
require a local session, but the LAN transport is still unencrypted HTTP: only
use LAN mode on a trusted network. COROS OAuth still requires `localhost:4321`
for its callback.

La interfaz de chat (`/`) y ajustes (`/settings`) es la shell «Personal AI»:
HTML semántico, CSS modular y módulos ES nativos servidos bajo `/assets/*`, sin
framework ni bundler. Las páginas no llevan estilos ni scripts inline y se
sirven con CSP estricta (`script-src 'self'`, `style-src 'self'`,
`frame-ancestors 'none'`); los assets exigen sesión y se revalidan con `ETag`
(`Cache-Control: private, no-cache`) mientras el HTML usa `Cache-Control: no-store`.
La pantalla de login conserva su plantilla y autoriza su único CSS/JS inline
mediante hashes SHA-256 en la CSP.

## Autenticación local (Personal AI)

La aplicación exige iniciar sesión antes de mostrar el chat, los ajustes, las
API, las conexiones SSE y los recursos estáticos. No hay registro público ni
usuarios por defecto: el administrador inicial se crea una sola vez desde una
terminal interactiva:

```bash
pnpm auth:init       # pide usuario, nombre visible y contraseña oculta
pnpm auth:reset      # restablece la contraseña y revoca todas las sesiones
pnpm auth:backup /ruta/fuera/del/repo/app.sqlite3
```

- La base SQLite se guarda fuera del repositorio en
  `~/.local/share/strands-sdk/app.sqlite3` (configurable con `STRANDS_DB_PATH`),
  con permisos `0600`/`0700`, migraciones versionadas y WAL.
- Las contraseñas se almacenan con `scrypt` asíncrono, salt individual y formato
  versionado. Las sesiones usan tokens opacos aleatorios: en SQLite solo se
  guarda su hash SHA-256 y la cookie es `HttpOnly`, `SameSite=Lax` y `Secure`
  por defecto.
- Sesión normal: máximo 24 h. «Recordarme»: máximo 30 días. Ambos son máximos
  absolutos; cerrar sesión o restablecer la contraseña revoca las sesiones y
  cierra sus conexiones SSE.
- Las cookies `Secure` requieren HTTPS. Para el HTTP LAN provisional hay que
  desactivarlo explícitamente con `AUTH_COOKIE_SECURE=false` (por ejemplo,
  `AUTH_COOKIE_SECURE=false pnpm dev:lan` o esa línea en `.env`). El servidor
  avisa de ello al arrancar. Sin esa configuración explícita, el login sobre
  HTTP plano no conservará la cookie en el navegador.
- No se usa `localStorage`, `sessionStorage` ni JWT para autenticar, guardar
  conversaciones o conservar datos del asistente. La única preferencia local es
  el estado plegado de la barra lateral en `localStorage` (`personal-ai.sidebar-collapsed`),
  con degradación silenciosa si el navegador lo bloquea. Las rutas COROS `/login`,
  `/callback` y `/logout` siguen separadas de las de la aplicación
  (`/auth/login`, `/auth/logout`, `/auth/session`).
- Si la base, las migraciones o el administrador no son válidos, el servidor no
  abre el puerto `4321` (`fail-closed`).
- Reversión de datos: detén el servicio, conserva la base actual y copia el
  respaldo en `~/.local/share/strands-sdk/app.sqlite3` con permisos `0600`;
  elimina los archivos `-wal`/`-shm` antiguos solo con el servicio detenido.
  No hay endpoints HTTP de respaldo, restauración ni administración de usuarios.

To opt in to a generic MCP server, add its exact HTTPS origin (no path or
trailing slash) to the comma-separated `MCP_TRUSTED_ORIGINS` in `.env` and restart
the web server. Then add its Streamable HTTP endpoint URL in Settings and assign
exact tool names to the main agent or an individual subagent. Unassigned
endpoints are not used. Only trust origins you control or have vetted: assigned
tools may receive conversation-derived arguments and perform remote actions.
Generic MCP has no credential fields, OAuth, redirects, or command transport.
Do not put secrets in prompts or URLs. Settings are stored in the ignored
`.agent-settings.json` file.

`/solution` remains the separate COROS experience; use the `localhost` address
for its OAuth callback. The two pages share one worker, so opening either chat
makes the other inactive. `pnpm reset` borra la memoria local, pero `POST /reset`
ya requiere una sesión iniciada (cookie de sesión y `Origin` exacto); para
empezar una conversación nueva con sesión abierta, guarda los ajustes o haz
`POST /reset` autenticado desde la propia interfaz.

---

Código del vídeo en el que monto, paso a paso, un agente con el [SDK de Strands Agents](https://strandsagents.com) que:

- 🧠 Habla con **GPT-6-Luna** de OpenAI.
- 🛠️ Usa una **tool propia** para calcular ritmos sin inventarse las cuentas.
- ⌚ Lee tus **entrenos reales de COROS** a través de su servidor **MCP**.
- 🤝 Consulta a **otros agentes** (nutricionista y fisio) como si fueran tools.
- 📅 **Crea entrenos** en tu calendario de COROS cuando se lo pides.
- 💾 Tiene **memoria**: recuerda lo que le contaste en otra conversación.

> **La idea:** un agente es un modelo dentro de un loop que decide qué tools usar. Strands te da el loop; tú pones el modelo, el prompt y las tools.

## El equipo

<table>
  <tr>
    <td align="center" width="33%">
      <img src="ui/img/entrenadora.png" width="128" alt="Entrenadora"><br>
      <b>Entrenadora</b><br>
      <sub>El agente principal. Lee tus datos, calcula ritmos, programa entrenos y decide a quién consultar.</sub>
    </td>
    <td align="center" width="33%">
      <img src="ui/img/nutricionista.png" width="128" alt="Nutricionista"><br>
      <b>Nutricionista</b><br>
      <sub>Comida, hidratación, geles y peso. Ve tu perfil, tu salud diaria y tu planificación.</sub>
    </td>
    <td align="center" width="33%">
      <img src="ui/img/fisio.png" width="128" alt="Fisio"><br>
      <b>Fisio</b><br>
      <sub>Recuperación, sueño, molestias y riesgo de lesión. Ve tu HRV, tu pulso en reposo y tu carga.</sub>
    </td>
  </tr>
</table>

## Cómo funciona

```mermaid
flowchart LR
    T([Tú]) -->|pregunta| E[🏃‍♀️ Entrenadora]
    E <-->|loop| M{{GPT-6-Luna}}
    E --> R[calcular_ritmo]
    E --> C[(MCP de COROS)]
    E --> N[🍏 Nutricionista]
    E --> F[🩺 Fisio]
    E --> MEM[(Memoria<br>.strands/memory)]
    N --> C
    F --> C
```

Cada agente es lo mismo: **modelo + system prompt + tools**. Lo que cambia es el prompt y qué tools de COROS ve cada uno.

## Empezar

Necesitas **Node.js 24+** (ejecuta TypeScript directamente), **pnpm**, una API key de OpenAI y una cuenta de COROS.

```bash
git clone https://github.com/midudev/strands-sdk-video.git
cd strands-sdk-video
pnpm install
cp .env.example .env   # y pon tu OPENAI_API_KEY
pnpm dev
```

Abre [`http://localhost:4321`](http://localhost:4321) y pulsa **Conectar COROS** arriba a la derecha para autorizar tu cuenta.

| Ruta | Qué carga |
|---|---|
| `/` | `src/agent.ts`, el que escribes tú (empieza vacío) |
| `/solution` | `src/agent.solution.ts`, la versión terminada |

El visor se reinicia cada vez que guardas un fichero de `src/`. A la izquierda verás cinco pasos (**Agente**, **Tool propia**, **MCP de COROS**, **Expertos** y **Memoria**) que se ponen en verde a medida que tu entrenadora los tiene.

## Los pasos

| # | Paso | Fichero | Qué aprendes |
|---|---|---|---|
| 1 | Primer agente | `src/agent.ts` | Modelo + system prompt = un agente que responde |
| 2 | Tool propia | `src/tools/ritmo.ts` | Definir una tool con `tool()` y un esquema de `zod` |
| 3 | MCP de COROS | `src/coros.ts` | Conectar un servidor MCP con OAuth y filtrar sus tools |
| 4 | Expertos | `src/agent.ts` | Un agente puede ser una tool de otro agente |
| 5 | Memoria | `src/agent.ts` | `MemoryManager` + `FileMemoryStore` para recordar entre conversaciones |

¿Te atascas? Cada fichero tiene su `*.solution.ts` al lado.

## Estructura

```
├── src/
│   ├── agent.ts              # aquí escribes tu entrenadora
│   ├── agent.solution.ts     # la entrenadora terminada
│   ├── coros.ts              # OAuth del MCP de COROS (ya hecho)
│   ├── coros.solution.ts     # cliente MCP con filtro de tools
│   └── tools/
│       ├── ritmo.ts          # tu tool de ritmos
│       └── ritmo.solution.ts
├── ui/                       # el chat: servidor, runner y visor
└── GUION.md                  # el guion completo del vídeo
```

## Scripts

| Comando | Qué hace |
|---|---|
| `pnpm dev` | Abre el chat en `http://localhost:4321` (requiere `pnpm auth:init` previo) |
| `pnpm dev:lan` | Igual que `pnpm dev`, pero escucha en `0.0.0.0:4321` para permitir el acceso desde la red local |
| `pnpm auth:init` | Crea el administrador inicial desde una terminal interactiva |
| `pnpm auth:reset` | Restablece la contraseña y revoca todas las sesiones (interactivo) |
| `pnpm auth:backup <destino>` | Copia en caliente la base SQLite a un destino fuera del repositorio |
| `pnpm reset` | Borra la memoria local (`.strands/`); `/reset` requiere sesión iniciada |
| `pnpm test` | Ejecuta las pruebas automatizadas con `node:test` |

## Privacidad

Tu API key (`.env`), los tokens de COROS (`.coros-auth.json`) y la memoria de la entrenadora (`.strands/`) se quedan en tu máquina: están en el `.gitignore`.

<div align="center">
<br>
<sub>Hecho con 💚 por <a href="https://midu.dev">midudev</a></sub>
</div>
