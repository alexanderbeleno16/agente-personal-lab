# Personal AI

![Tres pequeños robots cruzan senderos de luz menta y violeta entre un navegador y un teléfono que funciona como servidor con Termux, sobre un fondo de medianoche.](docs/assets/personal-ai.svg)

Personal AI es un proyecto en evolución hacia una plataforma autohospedada de
agentes de inteligencia artificial personalizables (*Agent Harness*). Busca
ofrecer una interfaz web para conversar con modelos locales y, progresivamente,
administrar agentes, herramientas, memoria y conversaciones sin depender de un
servicio de inferencia de pago.

El proyecto está orientado a equipos con recursos limitados, incluido Android
con Termux. Cada cuenta tiene conversaciones privadas que se conservan entre
sesiones y reinicios del servidor.

## Estado y características

### Disponibles en el código actual

- Chat web adaptable con respuestas por streaming, Markdown, bloques de código,
  copia y visualización de actividad de herramientas y subagentes.
- Historial por cuenta con búsqueda, archivo y ramas para editar o regenerar
  mensajes. Las respuestas en curso se pueden detener y volver a ver tras
  reconectar.
- Proveedores y modelos configurables: llama.cpp, compatible con OpenAI y
  Ollama, con prueba de conexión, descubrimiento, alta manual, selección
  predeterminada y selección por conversación desde el compositor.
- **Modelos → Explorar:** búsqueda y fichas de Hugging Face Hub con datos reales,
  caché local y estimaciones de compatibilidad por motor.
- Cada respuesta guarda la metadata real del proveedor, modelo, parámetros,
  uso de tokens, contexto, latencia y motivo de finalización, y la conserva
  aunque después se elimine el proveedor o el modelo.
- Autenticación local con un administrador, sesiones persistentes en SQLite y
  protección de rutas y recursos.
- Administración integrada de instrucciones del orquestador, subagentes y
  asignaciones de herramientas. Incluye una biblioteca dinámica del MCP Registry y un editor
  de endpoints personalizados.
- Acceso LAN configurable y documentación de un servicio independiente runit
  para Termux.

Estas capacidades están implementadas, pero la compatibilidad y el rendimiento
deben comprobarse en cada dispositivo y despliegue. La nueva interfaz continúa
en desarrollo.

### En evolución

La inferencia en navegador (WebGPU/WASM), las descargas de Hugging Face, los modelos por agente,
la compactación de contexto, la memoria del asistente y la continuidad de tareas
largas siguen en la [hoja de ruta](#hoja-de-ruta).

## Filosofía

- **Local primero:** la configuración principal llama a un servidor de
  inferencia en loopback; no requiere un proveedor de pago.
- **Privacidad y control:** el usuario administra el despliegue y sus datos.
  Autohospedado no significa automáticamente aislado: MCP puede enviar datos a
  servidores externos y HTTP LAN no cifra el tráfico.
- **Personalización y extensibilidad:** instrucciones, subagentes y herramientas
  configurables son una base para una plataforma más general.
- **Eficiencia:** se priorizan componentes ligeros y ventanas de contexto
  pequeñas, sin asumir que todos los modelos funcionarán en cualquier teléfono.
- **Seguridad:** la comodidad de acceso no debe eliminar autenticación, controles
  de origen ni protección del servidor de inferencia.

## Arquitectura actual

```mermaid
flowchart LR
    Browser["Navegador: chat y ajustes"]
    Server["Servidor HTTP Node.js"]
    Data["SQLite: cuentas, sesiones, historial, proveedores y modelos"]
    Settings["Archivo de ajustes del agente"]
    Runner["Proceso hijo: runner"]
    Agent["Strands: agente y subagentes"]
    Adapters["Adaptadores de proveedor"]
    Local["llama.cpp / Ollama en loopback o red privada"]
    External["Proveedor externo compatible con OpenAI (solo con autorización)"]
    MCP["Servidores MCP HTTPS y STDIO autorizados"]

    Browser -->|"HTTP: solicitudes y ajustes"| Server
    Server -->|"SSE: eventos y texto"| Browser
    Server --> Data
    Server --> Settings
    Server <-->|IPC, sin secretos en el entorno del hijo| Runner
    Runner --> Agent
    Agent -->|"API Chat Completions compatible con OpenAI"| Adapters
    Adapters --> Local
    Adapters -.->|"destino público autorizado"| External
    Server -->|"Streamable HTTP / STDIO"| MCP
```

El servidor crea un runner por turno y admite una generación a la vez. El
runner recibe por IPC el modelo resuelto, incluida su credencial si existe, y
devuelve texto y actividad estructurada; las variables `MODEL_SECRET_*` y
`MCP_SECRET_*` se eliminan del entorno heredado. La resolución ocurre en el
servidor y la selección del navegador solo transporta identificadores de
proveedor y modelo. SQLite guarda el historial visible por separado del
contexto que se vuelve a enviar al modelo, junto con la configuración de
proveedores, modelos y selección predeterminada. La API y el stream SSE se
limitan a la cuenta autenticada.

## Tecnologías

| Componente | Tecnología utilizada |
|---|---|
| Backend | Node.js y TypeScript; servidor HTTP de Node |
| Frontend | HTML, CSS y módulos JavaScript nativos, sin framework ni bundler |
| Agentes | `@strands-agents/sdk` 1.24.0 |
| Modelo | Adaptador OpenAI del SDK y `openai` 6.49.0, con proveedores configurables |
| Herramientas | `@modelcontextprotocol/client` 2.4.0 y Zod 4.6.7 |
| Autenticación e historial | SQLite mediante `node:sqlite` |
| Pruebas | `node:test` |
| Servicio opcional | `termux-services` y runit |

Las versiones de dependencias indicadas corresponden a la instalación
inspeccionada; `package.json` declara rangos y `pnpm-lock.yaml` registra la
resolución del proyecto.

## Requisitos

- Node.js 24 o posterior y pnpm.
- Un servidor de inferencia local, por ejemplo `llama-server` de llama.cpp en
  `http://127.0.0.1:8080/v1`, Ollama o un servidor compatible con OpenAI. La
  instalación inicial crea un proveedor `llama.cpp` local y un modelo
  `local-lfm`; puedes cambiarlos o añadir otros desde **Modelos**.
- Memoria RAM y almacenamiento suficientes para Node, el servidor de inferencia
  y el modelo elegido. No hay un mínimo universal validado: depende del modelo,
  su cuantización y el contexto.
- Un navegador moderno con JavaScript habilitado.
- Para Android: Termux con Node, pnpm y un `llama-server` compatible con el
  dispositivo. Para supervisión opcional, `termux-services` y runit. Consulta
  [TERMUX_SERVICE.md](TERMUX_SERVICE.md) para el procedimiento documentado.

El servidor web puede arrancar sin `llama-server`, pero las solicitudes de
inferencia fallarán hasta que esté disponible.

## Instalación y primer inicio

Desde una copia de este repositorio:

```bash
pnpm install
```

Si todavía no existe `.env`, crea la configuración inicial sin sobrescribir una
configuración previa:

```bash
cp .env.example .env
```

Si aún no existe el administrador, inicialízalo:

```bash
pnpm auth:init
```

`auth:init` solicita usuario, nombre visible y contraseña en una terminal
interactiva. No existen credenciales predeterminadas ni registro público; no
pases contraseñas como argumentos. Si ya inicializaste la base, no repitas el
alta.

Configura y arranca por separado tu servidor local de inferencia en
`127.0.0.1:8080`, con un modelo cargado. Después, desde la raíz del proyecto:

```bash
pnpm dev
```

Abre `http://localhost:4321/` e inicia sesión. La cookie es `Secure` por
defecto; para HTTP sin TLS fuera de un contexto local considerado seguro por el
navegador, se requiere la excepción provisional descrita en
[Acceso desde la red local](#acceso-desde-la-red-local).

## Configuración

El servidor y la CLI de autenticación cargan `.env` desde el directorio de
trabajo. Las variables ya presentes en el entorno tienen precedencia. No incluyas
contraseñas, tokens ni claves en la configuración de agentes o en URLs MCP.

Las siguientes variables son opcionales salvo cuando se indique una condición:

| Variable | Uso y valor predeterminado | Ejemplo seguro |
|---|---|---|
| `HOST` | Dirección de escucha web; `127.0.0.1`. `pnpm dev:lan` establece `0.0.0.0`. | `HOST=127.0.0.1` |
| `ALLOWED_HOSTS` | Hostnames adicionales exactos con puerto, separados por comas; vacío. Solo se aplican fuera del bind de loopback. | `ALLOWED_HOSTS=asistente.local:4321` |
| `LOCAL_LLM_BASE_URL` | URL base heredada del proveedor local; `http://127.0.0.1:8080/v1`. Se importa una sola vez a la base de proveedores. | `LOCAL_LLM_BASE_URL=http://127.0.0.1:8080/v1` |
| `LOCAL_LLM_MODEL` | Identificador heredado del modelo local; `local-lfm`. Se importa una sola vez y luego manda la configuración de **Modelos**. | `LOCAL_LLM_MODEL=local-lfm` |
| `LOCAL_LLM_TEMPERATURE` | Temperatura heredada del modelo local; `0.1`. | `LOCAL_LLM_TEMPERATURE=0.1` |
| `LOCAL_LLM_MAX_TOKENS` | Máximo heredado de tokens de **salida**; `512`. No establece el tamaño de la ventana de contexto. | `LOCAL_LLM_MAX_TOKENS=512` |
| `MODEL_SECRET_*` | Nombres de variables de entorno referenciados por los proveedores para credenciales. El valor se resuelve solo en el servidor y nunca se guarda en SQLite ni se envía al navegador. | `MODEL_SECRET_OPENAI=...` |
| `MCP_TRUSTED_ORIGINS` | Orígenes HTTPS MCP de confianza, separados por comas; vacío. Necesario para añadir endpoints MCP genéricos. | `MCP_TRUSTED_ORIGINS=https://mcp.example.org` |
| `MCP_CATALOG_ENABLED` | `false` desactiva la biblioteca oficial y su sincronización; las instalaciones siguen disponibles. | `MCP_CATALOG_ENABLED=false` |
| `HF_CATALOG_ENABLED` | `false` desactiva Explorar y las consultas de metadatos a Hugging Face. | `HF_CATALOG_ENABLED=false` |
| `HF_CATALOG_TTL_MINUTES` | Expiración de la caché de Hugging Face; de `1` a `1440` minutos, `60` por defecto. | `HF_CATALOG_TTL_MINUTES=60` |
| `STRANDS_DB_PATH` | Ruta de la base de autenticación e historial; por defecto `~/.local/share/strands-sdk/app.sqlite3`. | `STRANDS_DB_PATH=/ruta/privada/app.sqlite3` |
| `AUTH_COOKIE_SECURE` | Marca `Secure` en la cookie; `true`. `false` solo como excepción consciente para HTTP LAN de confianza. | `AUTH_COOKIE_SECURE=true` |
| `AUTH_SESSION_TTL_SECONDS` | Duración máxima de sesión normal; `86400`. | `AUTH_SESSION_TTL_SECONDS=86400` |
| `AUTH_REMEMBER_TTL_SECONDS` | Duración máxima al recordar sesión; `2592000`. | `AUTH_REMEMBER_TTL_SECONDS=2592000` |
| `AUTH_MAX_ACTIVE_SESSIONS` | Máximo de sesiones activas por usuario; `10`. | `AUTH_MAX_ACTIVE_SESSIONS=10` |
| `AUTH_LOGIN_MAX_ATTEMPTS` | Fallos por combinación IP/usuario antes del bloqueo; `5`. | `AUTH_LOGIN_MAX_ATTEMPTS=5` |
| `AUTH_LOGIN_WINDOW_SECONDS` | Ventana de intentos; `900`. | `AUTH_LOGIN_WINDOW_SECONDS=900` |
| `AUTH_LOGIN_LOCK_SECONDS` | Duración del bloqueo temporal; `900`. | `AUTH_LOGIN_LOCK_SECONDS=900` |
| `AUTH_LOGIN_MAX_IP_ATTEMPTS` | Fallos por IP antes del bloqueo; `20`. | `AUTH_LOGIN_MAX_IP_ATTEMPTS=20` |

La configuración de proveedores y modelos vive en la base SQLite compartida y se
administra desde **Modelos** (solo administradores). Las variables
`LOCAL_LLM_*` solo se importan en el primer arranque de una base existente; a
partir de ahí la interfaz tiene prioridad y los reinicios no pisan cambios del
usuario. `OPENAI_BASE_URL` y `COROS_ENABLED` pertenecen a la solución heredada,
no son requisitos del chat principal.

## Conversaciones

- **Nuevo chat** abre un borrador. La conversación existe desde que el servidor
  acepta el primer mensaje y recibe un título breve basado en ese mensaje.
- **Conversaciones recientes** agrupa por fecha. **Buscar chats** busca en títulos
  y en el texto de los mensajes, incluidos los chats archivados en su propia
  pestaña. El menú de cada chat permite renombrar, archivar, desarchivar o
  eliminar con confirmación.
- **Editar** y **Regenerar** abren una rama con los mensajes anteriores al punto
  elegido y conservan la conversación original. La nueva respuesta de esa rama
  se genera sin ejecutar herramientas.
- Si se corta la conexión del navegador, la generación puede seguir en el
  servidor. Al reconectar se recupera el avance. **Detener** conserva el texto
  parcial; si el servidor se interrumpe, la respuesta queda marcada como
  interrumpida con el último avance guardado. Las respuestas incompletas quedan
  visibles y no se reenvían al modelo como contexto.

## Modelos y proveedores

El administrador abre **Modelos** (`/models`) para gestionar proveedores y
modelos. Cada proveedor declara un tipo, una URL base, si está habilitado y si
autoriza destinos externos; las credenciales se referencian con una variable
`MODEL_SECRET_*`, nunca por su valor. Desde la misma vista se prueba la
conexión, se descubren modelos, se añaden o editan modelos manualmente, se
habilita o deshabilita cada modelo y se define el predeterminado.

### Tipos y adaptadores

- **llama.cpp:** inferencia por Chat Completions compatible con OpenAI.
  Descubrimiento y prueba usan `/v1/models`, `/props` y `/health` (los dos
  últimos en la raíz del servidor, fuera de `/v1`).
- **Compatible con OpenAI:** infiere por `/v1/chat/completions` y descubre
  mediante `/v1/models`; los límites de contexto solo se registran si el
  servidor los declara.
- **Ollama:** descubre con `/api/tags`, `/api/show` (hasta cuatro consultas
  simultáneas) y `/api/version`; la inferencia usa su endpoint compatible con
  OpenAI `/v1/chat/completions`.

`src/provider-core.ts` concentra contratos, validación, referencias de
credenciales, clasificación de direcciones y transporte seguro;
`src/provider-adapters.ts` implementa los tres adaptadores; `src/providers.ts`
persiste y resuelve configuración y selecciones. `src/agent.ts` construye un
`OpenAIModel` nuevo por turno con el modelo resuelto, sin instancias fijas.

### Capacidades y parámetros

Cada modelo guarda temperatura, máximo de tokens y top-p opcionales, y
capacidades con estado `unknown`, `declared` o `confirmed` para herramientas,
visión y ventana de contexto. Los valores no declarados no se inventan: un
modelo sin datos no recibe límites supuestos. Si `tools` es `unsupported`, el
agente no expone herramientas en ese turno. Los valores `confirmed` se
conservan cuando se vuelve a descubrir el proveedor.

### Selección y metadata

El compositor incluye un selector de modelos con búsqueda local sobre el
catálogo público. La selección puede ser la predeterminada del servidor o una
selección explícita por conversación; cambiarla conserva el historial. Si el
proveedor o el modelo desaparecen o se deshabilitan, el envío falla con un
mensaje claro y nunca se elige otro modelo en silencio. Cada respuesta persiste
y muestra de forma plegable el proveedor, modelo, parámetros, uso de tokens,
contexto, latencia y motivo de finalización realmente informados. Esa metadata
histórica sobrevive a la eliminación posterior del proveedor o del modelo.

### Red y credenciales

- Solo se permiten destinos `http`/`https` sin credenciales en la URL; se
  rechazan URLs con consulta, fragmento, rutas normalizadas peligrosas y
  redirecciones.
- Loopback y redes privadas están permitidos por defecto. Link-local, rangos de
  metadata cloud, multicast y direcciones no válidas se bloquean. Un destino
  público requiere autorización explícita del proveedor, y un host que resuelva
  a direcciones locales y públicas a la vez se rechaza.
- La comprobación DNS se aplica antes de cada solicitud; las respuestas JSON se
  leen con límites de tamaño y tipo de contenido.
- Las variables `MODEL_SECRET_*` no se imprimen en respuestas de proveedor, SSE
  ni historial. El runtime redacta coincidencias en eventos, errores y metadata,
  incluso si el modelo divide la credencial entre deltas del stream.

### Explorar el catálogo de Hugging Face

Un administrador puede abrir **Modelos → Explorar** y buscar por nombre o
repositorio, filtrar por formato y tarea, y usar **Filtros y orden** para afinar
por autor, etiquetas, familia, arquitectura, licencia o parámetros indexados.
Cada ficha separa la información general, los archivos de una revisión y las
estimaciones de compatibilidad. **Mis modelos** y **Proveedores** siguen
administrando los modelos que Personal AI puede seleccionar para inferencia.

La búsqueda consulta la API pública de Hugging Face desde el servidor. La caché
guarda las consultas recientes en una base separada y muestra la fecha de la copia
cuando falla la actualización. **Actualizar** solicita una revalidación manual.
Las descargas, la instalación y los motores WebGPU/WASM siguen pendientes. Los
modelos restringidos conservan el proceso de acceso del Hub. Para ver el alcance
de los filtros, las reglas por motor y los controles de red, consultá
[la documentación técnica](docs/hugging-face-library.md).

## Ejecución y procesos

| Acción | Comando o procedimiento |
|---|---|
| Iniciar manualmente | `pnpm dev` |
| Iniciar con escucha LAN | `pnpm dev:lan` |
| Detener ejecución manual | `Ctrl+C` en su terminal |
| Reiniciar ejecución manual | Detenerla e iniciar nuevamente con el comando elegido |
| Recuperar acceso | `pnpm auth:reset` en una terminal interactiva; revoca las sesiones |
| Respaldar cuentas e historial | `pnpm auth:backup /ruta/privada/respaldo.sqlite3`; destino nuevo fuera del proyecto |

Usa una sola instancia del servidor por base de datos. `pnpm reset` es un
comando heredado **destructivo**: elimina `.strands/`. Para empezar una
conversación usa **Nuevo chat** en la barra lateral.

En Termux, [TERMUX_SERVICE.md](TERMUX_SERVICE.md) documenta la instalación y los
comandos `sv status`, `sv up`, `sv down` y `sv restart` para `strands-sdk`.
El estado actual de ese servicio depende del dispositivo y debe comprobarse
allí. El servicio documentado no administra `llama-server` ni configura
Termux:Boot.

## Acceso desde la red local

En el dispositivo anfitrión, `pnpm dev:lan` escucha en `0.0.0.0:4321`. Desde
otro dispositivo de la misma red, abre una dirección como
`http://192.168.1.20:4321/`, sustituyendo la IP de ejemplo por la del anfitrión.
El servidor acepta hosts IPv4 privados en modo LAN y hostnames adicionales
configurados en `ALLOWED_HOSTS`; los POST requieren un `Origin` HTTP que coincida
exactamente con el `Host`.

> **Advertencia:** HTTP LAN no cifra la contraseña, la cookie ni el contenido.
> Para que el navegador acepte la cookie en HTTP LAN puede ser necesario iniciar
> con `AUTH_COOKIE_SECURE=false pnpm dev:lan`. Es una excepción provisional:
> úsala únicamente en una red de confianza, no abras el puerto en el router y no
> expongas el servicio a Internet.

HTTPS y Tailscale aún no están integrados. El control actual exige un origen
`http://` para POST, por lo que un proxy HTTPS requiere adaptar y probar
explícitamente la validación antes de usarlo. Mantén `llama-server` accesible
solo en loopback y verifica su escucha en el anfitrión: la configuración del
cliente no protege por sí sola un servidor de inferencia expuesto.

## Agentes, herramientas y MCP

El administrador abre **Orquestador** (`/orchestrator`), **Agentes** (`/agents`),
**Herramientas** (`/tools`), **Servidores MCP** (`/mcp`) y **Modelos** (`/models`)
directamente desde la barra lateral. El chat permanece en la misma sesión al
navegar. `/settings` abre la configuración general; **Memoria** indica su estado
pendiente. Se admiten hasta ocho subagentes y ocho servidores MCP configurados.

1. Busca en **Explorar**, abre una ficha o pulsa **+** para revisar endpoints
   y paquetes publicados. **Añadir** también permite configurar un servidor
   personalizado. **Importar JSON** acepta un objeto de servidores o
   `mcpServers`, con `url`/`headers` o `command`/`args`/`env`/`cwd`. Selecciona
   las entradas y guárdalas individualmente. Se proponen deshabilitadas.
2. Autoriza el origen HTTP o el ejecutable y sus argumentos en el anfitrión.
   Desde **Instalados**, habilita el servidor. Usa **Probar** para verificarlo
   sin dejar iniciada una conexión nueva, o **Conectar** para descubrir sus
   herramientas. Añadir o editar una ficha no ejecuta comandos ni instala paquetes.
3. Desde las herramientas descubiertas, marca el orquestador o los subagentes
   autorizados; cada permiso se guarda por separado. Se conservan las
   asignaciones manuales. Los cambios de instrucciones y subagentes se aplican
   en la siguiente generación y conservan el historial.

### Biblioteca dinámica

El backend consulta la [API oficial del MCP Registry (`v0.1`)](https://github.com/modelcontextprotocol/registry/blob/main/docs/reference/api/official-registry-api.md).
Recorre `GET /v0.1/servers` con `version=latest`, cursors opacos y páginas de
hasta 100. La sincronización inicial es completa; después, `updated_since`
usa el mismo punto de partida durante todo el recorrido, con dos minutos de
solapamiento. Una reconciliación completa diaria detecta fichas ausentes.
Los cambios se publican juntos tras validar todas las páginas. Las respuestas
fallidas, inválidas o vacías en una reconstrucción conservan la última caché
válida. El cursor y las páginas ya validadas quedan en SQLite, así que el
servicio puede retomar una descarga interrumpida y publicar el conjunto solo
cuando termina. Los recorridos de más de un día se reinician. El servicio
reintenta con espera creciente y permite una sincronización a la vez, aunque
no haya navegadores conectados. La primera descarga del registro completo
puede tardar varios minutos. La administración distingue la descarga de
páginas de la publicación en SQLite. Ambas se
ejecutan en un hilo separado; SQLite usa WAL para permitir consultas durante
las escrituras. La primera creación de índices de una caché existente puede
tardar más al arrancar.

La caché usa `node:sqlite`, también empleado por autenticación, en
`<STRANDS_DB_PATH>.mcp-catalog.sqlite3`. La interfaz lee páginas locales de 24
fichas. Busca por nombre, identificador, descripción, publicador, palabras
clave y categoría. Las categorías se infieren por reglas de texto; **Publicados**
y **Actualizados** usan las fechas de la versión en los últimos 30 días. El
historial se consulta por ficha con paginación y se puede volver a ver desde la
caché; no se replica todo el historial del registro.

Las fichas muestran los metadatos publicados y distinguen sus requisitos de
las herramientas que descubre una conexión real. Los iconos PNG, JPEG y WebP
publicados se cargan bajo demanda, en una cola de cuatro descargas simultáneas,
y se guardan localmente (hasta 128 iconos de 512 KiB, con dimensiones limitadas).
El backend exige HTTPS, valida y fija una
IPv4 pública, no sigue redirecciones y rechaza SVG. Cuando no hay un icono
compatible, usa un símbolo de la categoría.

En **Gestionar catálogo** puedes ver el estado, la fecha, el número de fichas
y el espacio ocupado por SQLite; cambiar el intervalo de **60 minutos** (entre
5 y 1.440); actualizar o reconstruir. **Limpiar caché** pide confirmación y
detiene la sincronización en curso, borra únicamente los datos del catálogo y
compacta el archivo para recuperar espacio. El tamaño de la caché queda en cero
y SQLite conserva un archivo pequeño con la estructura y el intervalo elegido.
**Reconstruir** vuelve a consultar inmediatamente el registro; si no se
solicita, se reconstruye en el siguiente ciclo.
Las instalaciones conservan sus versiones, credenciales y permisos aunque una
ficha cambie o desaparezca. Los metadatos del registro no prueban que un
servidor sea confiable ni que funcione en Termux.

### Políticas del anfitrión

Para **Streamable HTTP**, autoriza primero el origen HTTPS exacto en
`MCP_TRUSTED_ORIGINS`. No se permiten credenciales en URLs, parámetros,
fragmentos, cookies ni redirecciones. Las cabeceras `Authorization` y `X-*`
pueden referenciar variables `MCP_SECRET_…`: define sus valores únicamente en
el entorno privado del servidor. El mapeo de cabeceras debe coincidir con
`MCP_HTTP_HEADER_POLICY` para el identificador y la URL exactos. Ejemplo de
política, sin valores secretos:

```json
{"context7":{"url":"https://mcp.context7.com/mcp","headers":{"authorization":"MCP_SECRET_CONTEXT7_AUTHORIZATION"}}}
```

Para **STDIO**, coloca un programa previamente revisado e instalado en el
anfitrión y declara `MCP_STDIO_POLICY` como JSON. Cada identificador debe
coincidir exactamente en ruta absoluta del ejecutable, argumentos, referencias
de entorno y directorio de trabajo si lo usas. Ejemplo con rutas ilustrativas:

```json
{"local_docs":{"command":"/ruta/privada/bin/servidor-mcp","args":[],"env":{},"cwd":"/ruta/privada/datos"}}
```

El administrador debe confirmar el arranque desde la interfaz. **Habilitado**
no significa **Conectado**, y guardar o importar un servidor nuevo no lo
arranca. Los procesos se ejecutan sin shell bajo el usuario de Personal AI.
La política no aísla archivos, red, CPU o RAM: en Termux, autoriza solo código
local de confianza que no descargue paquetes, arranque demonios ni deje
descendientes persistentes. No incluyas secretos en argumentos o URLs.

Las configuraciones se guardan en `.agent-settings.json`; los valores secretos
y el estado de las conexiones no se guardan allí. El backend comparte cada
conexión entre administración y chat, la cierra al desconectar, modificar o
deshabilitar su configuración y limita la inicialización, las llamadas y el
tiempo ocioso. Las URLs heredadas conservan el inicio bajo demanda cuando
existen asignaciones, salvo que el administrador las desconecte. No se admite
OAuth genérico; el catálogo tampoco verifica servicios externos al navegarlo.

El repositorio conserva la solución deportiva y su integración COROS como
material heredado. No son requisitos del chat personal. La shell actual cambia
la ruta de `/solution` a `/`, por lo que esa solución no debe
considerarse una pantalla independiente funcional.

## Seguridad y privacidad

- El servidor falla de forma cerrada si no puede abrir la base o no existe un
  único administrador activo.
- Las contraseñas usan `scrypt` con sal; las sesiones usan tokens opacos y la
  base almacena sus hashes. Las cookies son `HttpOnly`, `SameSite=Lax` y
  `Secure` por defecto.
- Las rutas sensibles requieren sesión; ajustes, proveedores/modelos y rutas
  heredadas de COROS requieren administrador. El catálogo público de modelos
  requiere sesión y solo expone identificadores y metadata no secreta. Hay
  límites temporales de intentos de inicio de sesión en memoria.
- Los proveedores aplican validación SSRF, bloqueo de redirecciones y
  autorización explícita para destinos públicos; las credenciales se resuelven
  solo en el servidor, se pasan al runner por IPC y se redactan del stream, los
  errores y el historial.
- Se validan `Host` y `Origin` para las solicitudes admitidas; la shell usa CSP
  y el Markdown trata HTML sin procesar como texto y restringe enlaces.
- La base de autenticación e historial está fuera del repositorio por defecto. Protege sus
  respaldos, `.env`, los ajustes, los registros y cualquier dato de modelo o
  conversación. `.gitignore` no sustituye los permisos ni el cifrado.
- El historial se aísla por cuenta. Las herramientas MCP asignadas pueden
  ejecutar acciones; todavía no hay un sistema general de confirmaciones por
  llamada.

## Estructura del proyecto

```text
.
├── src/
│   ├── agent.ts             # Agente personal y subagentes
│   ├── agent-config.ts      # Ajustes, validación de red y MCP
│   ├── mcp-catalog.ts       # Sincronización y caché SQLite del MCP Registry
│   ├── catalog-icons.ts     # Validación y descarga diferida de iconos
│   ├── conversations.ts     # Historial, ramas, selección de contexto y modelo
│   ├── providers.ts         # Persistencia y resolución de proveedores/modelos
│   ├── provider-core.ts     # Contratos, validación SSRF, secretos y transporte
│   ├── provider-adapters.ts # Prueba y descubrimiento llama.cpp/OpenAI/Ollama
│   ├── mcp-manager.ts       # Conexiones MCP, descubrimiento y permisos
│   ├── auth/                # Autenticación, sesiones y CLI
│   ├── agent.solution.ts    # Solución heredada
│   ├── coros*.ts            # Integración heredada
│   └── tools/               # Herramientas heredadas
├── docs/
│   ├── hugging-face-library.md    # Contrato, caché y compatibilidad del catálogo
│   └── implementation-progress.md # Estado y evidencia por fase
├── ui/
│   ├── server.ts            # Arranque HTTP
│   ├── app.ts               # Rutas, API de proveedores y SSE
│   ├── chat-runtime.ts      # Generación, selección, redacción y guardado
│   ├── chat-provider.ts     # Proceso hijo e IPC del modelo resuelto
│   ├── runner.ts            # Adaptación de eventos de Strands
│   ├── index.html           # Chat y selector de modelos
│   ├── settings.html        # Administración, Modelos y biblioteca MCP
│   ├── assets/              # Estilos y módulos del frontend
│   └── *.test.ts            # Pruebas automatizadas
├── package.json             # Scripts y dependencias
├── pnpm-lock.yaml           # Dependencias resueltas
├── TERMUX_SERVICE.md        # Servicio runit en Termux
└── GUION.md                 # Material histórico del proyecto original
```

## Desarrollo y pruebas

```bash
pnpm test
```

El script ejecuta las pruebas `ui/*.test.ts`, incluidas pruebas de autenticación
que crean y limpian bases y directorios temporales, y pruebas de proveedores
contra servidores HTTP locales de prueba. Revísalas antes de ejecutarlas en un
entorno sensible. No hay script de compilación en `package.json`;
`tsconfig.json` configura TypeScript sin emisión. La comprobación estricta de
los módulos de producción se ejecutó con Node 24 y TypeScript (`tsc --noEmit`
sobre `src/*.ts`, `src/auth/*.ts` y los módulos principales de `ui/`) sin
errores; el detalle y el comando exacto están en
[docs/implementation-progress.md](docs/implementation-progress.md).

En Kubuntu se verificó la sincronización completa de una consulta filtrada del
registro oficial (12 fichas), el historial, una actualización incremental y
la reanudación sin publicar resultados parciales (2.000 fichas en 20 páginas).
El recorrido público sin filtro superó el límite de diez minutos de esa prueba.
Las pruebas de conexión y procesos usan servidores locales de prueba.

## Hoja de ruta

La clasificación se refiere a la evidencia del código y la documentación, no a
una certificación del despliegue actual en un teléfono.

- [x] Código de acceso LAN y autenticación local.
- [x] Pruebas automatizadas de autenticación y documentación de runit.
- [x] Navegación de módulos y biblioteca MCP adaptable, validada en Chromium en Kubuntu.
- [ ] Validación del diseño en dispositivos físicos.
- [x] Historial persistente y conversaciones independientes, con cancelación y recuperación en SSE.
- [x] Selección de modelos y proveedores configurables (llama.cpp, compatible con OpenAI y Ollama), con administración, selector por conversación y metadata por respuesta.
- [x] Administración general del orquestador, agentes y subagentes.
- [x] Biblioteca dinámica de Hugging Face: búsqueda, fichas, archivos, compatibilidad y validación responsive en Chromium (390/768/1440).
- [ ] Descargas e instalación desde Hugging Face, inferencia en navegador (WebGPU/WASM) y modelos por agente.
- [ ] Validación real de proveedores llama.cpp/Ollama y del catálogo de Hugging Face en Moto G54/Termux.
- [x] Catálogo dinámico del MCP Registry con caché SQLite, búsqueda, fichas y administración de la sincronización.
- [x] Configuración HTTP/STDIO, importación y descubrimiento con permisos explícitos.
- [ ] Medir una primera sincronización completa del registro público sin filtro.
- [ ] Validación del catálogo, integraciones MCP y consumo de recursos en el Moto G54.
- [ ] Memoria persistente para el asistente personal.
- [ ] Gestión integral del contexto y continuidad de ejecución.
- [ ] PWA instalable.
- [ ] HTTPS y acceso remoto seguro, incluido Tailscale.
- [ ] Arranque automático con Termux:Boot.
- [ ] Optimización y validación final en dispositivos de recursos limitados.

El objetivo futuro es permitir conversaciones y tareas prolongadas mediante
compactación, recuperación de información y reanudación segura.

## Limitaciones actuales

- Se ejecuta un turno local a la vez. Si el servidor se interrumpe, se
  recupera el avance guardado; la inferencia y las herramientas no se ejecutan
  de nuevo automáticamente.
- El contexto restaurado admite hasta 64 turnos completos o 192 KiB. El modelo
  puede imponer un límite menor. Si se alcanza un límite, el historial se
  conserva y se puede iniciar otro chat o una rama desde un mensaje anterior.
- Quedan pendientes los modelos por agente, la inferencia en navegador,
  las descargas de Hugging Face, la compactación, la memoria a largo plazo y la reanudación de
  tareas. Detener la respuesta no revierte acciones que una herramienta ya haya
  ejecutado.
- Las pruebas de proveedores de inferencia usan servidores HTTP locales de
  prueba. La biblioteca Explorar sí se comprobó contra la API oficial del Hub
  y en Brave/Chromium en Kubuntu. Quedan pendientes la inferencia real con
  `llama-server`/Ollama y las pruebas en Moto G54/Termux.
- El rendimiento, la disponibilidad de herramientas del modelo y el
  comportamiento ante desbordamiento deben validarse con el servidor y el
  hardware concretos.

## Créditos y licencia

El punto de partida fue
[midudev/strands-sdk-video](https://github.com/midudev/strands-sdk-video),
creado por [midudev](https://midu.dev). Este proyecto ha evolucionado hacia un
propósito general distinto.

No se encontró un archivo de licencia en la copia versionada inspeccionada. No se
declara aquí una licencia nueva; consulta al titular y el repositorio de origen
para determinar los permisos y las obligaciones aplicables.
