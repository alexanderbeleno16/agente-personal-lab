# Servicio permanente `strands-sdk` con termux-services (runit)

Este documento describe la instalación y administración del servicio runit de la
aplicación web de `strands-sdk-video` en Termux/Android. No usa `sudo`, `systemd`
ni `proot`.

## Estado de la instalación

- Servicio instalado en `$PREFIX/var/service/strands-sdk`.
- Registros en `$PREFIX/var/log/sv/strands-sdk/`.
- El servicio está instalado y probado. La autenticación local está desplegada
  y el servicio se reinició manualmente; `down` sigue presente, por lo que no
  hay arranque automático. El administrador inicial ya está creado y el script
  `run` incluye `AUTH_COOKIE_SECURE=false` de forma provisional para HTTP LAN.
- Si falta la base o el administrador único activo, el servidor no abre el
  puerto `4321` (fail-closed).
- `llama-server` no forma parte de este servicio: se administra por separado y,
  con la configuración inicial, escucha en `127.0.0.1:8080`. La interfaz
  **Modelos** permite configurar y probar otros proveedores locales o privados
  (llama.cpp, compatible con OpenAI u Ollama).
- `Termux:Boot` no está instalado ni configurado.

## Modo de ejecución (producción)

La aplicación no usa Astro, Vite ni un servidor de desarrollo con recarga:
`package.json` ejecuta directamente `node ui/server.ts` (y `dev:lan` solo añade
`HOST=0.0.0.0`). Node 24 ejecuta TypeScript nativamente. El `watch('src')` de
`ui/server.ts` únicamente reinicia el proceso hijo del agente cuando cambian
fuentes; no es un servidor de desarrollo.

Por eso el servicio ejecuta el mismo servidor real con:

```sh
exec node ui/server.ts
```

desde el directorio del proyecto, con `NODE_ENV=production` y `HOST=0.0.0.0`.
No se copian secretos al script de runit: la aplicación sigue leyendo `.env`
desde su directorio de trabajo. Las variables exportadas por el servicio tienen
precedencia sobre `.env` si coinciden.

## Archivos creados

### `$PREFIX/var/service/strands-sdk/run`

```sh
#!/data/data/com.termux/files/usr/bin/sh
# Servicio runit de strands-sdk para Termux. No contiene credenciales.
export HOME=/data/data/com.termux/files/home
export PREFIX=/data/data/com.termux/files/usr
export PATH="$PREFIX/bin:$HOME/.local/bin"
export HOST=0.0.0.0
export NODE_ENV=production
# HTTP LAN provisional: cookies sin Secure hasta disponer de HTTPS.
export AUTH_COOKIE_SECURE=false
cd "$HOME/server/apps/strands-sdk-video" || exit 1
exec node ui/server.ts
```

`exec` sustituye el proceso de shell por Node para que runit supervise
directamente al servidor. `HOST=0.0.0.0` conserva el modo LAN y sus validaciones
de `Host`/`Origin`; no se añadió ninguna ruta hardcodeada de IP.

### `$PREFIX/var/service/strands-sdk/log/run`

```sh
#!/data/data/com.termux/files/usr/bin/sh
export PATH="/data/data/com.termux/files/usr/bin:/usr/bin:/bin"
LOG_DIR="${LOGDIR:-/data/data/com.termux/files/usr/var/log}/sv/strands-sdk"
mkdir -p "$LOG_DIR" || exit 1
exec svlogd -tt "$LOG_DIR"
```

### `$PREFIX/var/service/strands-sdk/down`

Archivo vacío que impide el arranque automático mientras el servicio no se
habilite explícitamente.

### `$PREFIX/var/log/sv/strands-sdk/config`

```text
# Rotación de logs de strands-sdk (sintaxis svlogd sin espacio):
# ~1 MiB por archivo, 5 archivos históricos y rotación diaria si hay contenido.
s1048576
n5
t86400
```

La sintaxis de `svlogd` no lleva espacio entre la opción y el valor. El límite
aproximado es de 6 MiB por servicio (archivo actual + 5 históricos), además de
la rotación diaria si hay contenido.

## Procedimiento de instalación reproducible

1. Verificar `termux-services` y el supervisor:

   ```sh
   pkg list-installed | grep -E '^(termux-services|runit)/'
   command -v sv sv-enable sv-disable svlogd runsvdir
   pgrep -af runsvdir
   ```

2. Comprobar que el puerto `4321` está libre y que no hay otra instancia de
   `node ui/server.ts` (no ejecutar `pnpm dev`/`pnpm dev:lan` a la vez que el
   servicio):

   ```sh
   curl -sS --max-time 1 http://127.0.0.1:4321/ >/dev/null
   pgrep -af 'node ui/server.ts'
   ```

3. Crear el directorio de logs y su `config`:

   ```sh
   mkdir -p "$PREFIX/var/log/sv/strands-sdk"
   chmod 700 "$PREFIX/var/log/sv/strands-sdk"
   ```

   Copiar el contenido de `config` mostrado arriba en
   `$PREFIX/var/log/sv/strands-sdk/config` y aplicar `chmod 600`.

4. Crear `$PREFIX/var/service/strands-sdk/` con `run`, `log/run` y `down` según
   los archivos mostrados arriba. Los directorios y scripts deben tener permisos
   `700`; `down` y `config`, `600`. Es recomendable preparar el directorio en
   staging y moverlo de una vez a `$PREFIX/var/service/` para que `runsvdir` no
   vea un servicio incompleto.

5. Esperar unos segundos a que `runsvdir` detecte el servicio y verificar su
   estado inicial detenido:

   ```sh
   export SVDIR="$PREFIX/var/service"
   export LOGDIR="$PREFIX/var/log"
   sv status strands-sdk
   # down: strands-sdk: ...; run: log: (pid ...)
   ```

6. Probar manualmente, sin habilitar el arranque automático:

   ```sh
   sv up strands-sdk
   sv status strands-sdk
   curl -fsS http://127.0.0.1:4321/ >/dev/null
   curl -fsS http://<IP-LAN-DEL-MOTO>:4321/ >/dev/null
   sv restart strands-sdk
   sv down strands-sdk
   ```

   `sv up` inicia el servicio aunque exista `down`; `down` sigue impidiendo que
   se inicie automáticamente al reiniciar Termux/servicios.

## Administración

Si `sv` responde `unable to change to service directory`, exportar primero las
variables de termux-services en esa shell:

```sh
export SVDIR="$PREFIX/var/service"
export LOGDIR="$PREFIX/var/log"
```

| Acción | Comando |
| --- | --- |
| Ver estado | `sv status strands-sdk` |
| Iniciar manualmente (sin autostart) | `sv up strands-sdk` |
| Detener | `sv down strands-sdk` |
| Reiniciar | `sv restart strands-sdk` |
| Ver logs en vivo | `tail -F "$LOGDIR/sv/strands-sdk/current"` |
| Recargar configuración de rotación | `sv hup strands-sdk/log` |
| Habilitar autostart y arrancar | `sv-enable strands-sdk` (equivale a `rm -f "$SVDIR/strands-sdk/down" && sv up strands-sdk`) |
| Deshabilitar autostart y detener | `sv-disable strands-sdk` (equivale a `touch "$SVDIR/strands-sdk/down" && sv down strands-sdk`) |

El autostart se controla con la presencia de `down`; `sv-enable`/`sv-disable`
son los envoltorios de Termux. No habilitar el autostart hasta aceptar el riesgo
de seguridad.

## Logs y rotación

- Directorio: `/data/data/com.termux/files/usr/var/log/sv/strands-sdk/`
- Archivo activo: `current`
- Históricos: `@<timestamp>.s`
- Configuración: `config` (rotación a ~1 MiB, 5 históricos, `t86400`)
- El logger `svlogd -tt` añade marcas de tiempo y sigue supervisado por runit
  aunque el servidor esté detenido; esto es normal en runit.
- Para reiniciar solo el logger: `sv down strands-sdk/log && sv up strands-sdk/log`.

## `llama-server` independiente

El script `run` de `strands-sdk` no inicia, detiene ni reinicia `llama-server`.
La web puede arrancar y responder aunque `llama-server` esté apagado; las
peticiones al modelo fallarán hasta que el servidor local configurado esté
disponible (por defecto `127.0.0.1:8080`). La configuración de proveedores y
modelos se guarda en la base SQLite compartida; las credenciales de proveedores
externos se referencian con variables `MODEL_SECRET_*` del entorno privado del
servicio y nunca se escriben en el repositorio ni en la interfaz. Cuando se
configure como servicio, `llama-server` debe ser un servicio runit separado, por
ejemplo `llama-server`, sin compartir el directorio ni el script de
`strands-sdk`.

## Autenticación local y despliegue

La aplicación usa autenticación propia con sesiones persistentes en SQLite.
La base se guarda por defecto en `~/.local/share/strands-sdk/app.sqlite3`
(fuera del repositorio y de `ui/`, permisos `0600` en archivos y `0700` en el
directorio propio), configurable con `STRANDS_DB_PATH`.

1. Con el servicio detenido (o antes de reiniciarlo), crear el administrador
   inicial desde una terminal interactiva en el proyecto:

   ```bash
   cd "$HOME/server/apps/strands-sdk-video"
   pnpm auth:init
   ```

   Pide usuario, nombre visible y contraseña oculta con confirmación. No hay
   credenciales por defecto ni registro público. Para recuperar el acceso:
   `pnpm auth:reset` (también interactivo; revoca todas las sesiones). Para
   respaldar cuentas e historial en caliente:
   `pnpm auth:backup /ruta/fuera/del/repo/app.sqlite3`.

2. Como el servicio actual usa HTTP plano en la LAN, añadir explícitamente al
   script `run` la línea siguiente antes de `exec` (el valor por defecto de las
   cookies es `Secure`, que requiere HTTPS y no se conservaría sobre HTTP):

   ```sh
   export AUTH_COOKIE_SECURE=false
   ```

   Es una configuración provisional para una red local de confianza. El
   servidor muestra un aviso al arrancar y nunca desactiva `Secure`
   automáticamente. Si algún día se publica con HTTPS/Tailscale/proxy inverso,
   eliminar esa línea para recuperar las cookies `Secure`.

3. Reiniciar manualmente el servicio y comprobar el estado:

   ```sh
   export SVDIR="$PREFIX/var/service" LOGDIR="$PREFIX/var/log"
   sv restart strands-sdk
   sv status strands-sdk
   tail -n 20 "$LOGDIR/sv/strands-sdk/current"
   ```

4. Abrir `http://<IP-LAN>:4321/`: debe redirigir a la pantalla de login
   «Personal AI». Sin sesión, `/`, `/solution`, `/settings`, `/api/settings`,
   `/api/conversations`, `/events`, estáticos, `/assets/*` y rutas COROS
   quedan denegados. Tras iniciar sesión aparecen el chat y el botón «Salir».
   Las páginas de la shell se sirven con CSP estricta y sus assets bajo
   `/assets/*` (401 sin sesión, `ETag`/304 y `Cache-Control: private, no-cache`;
   el HTML, `Cache-Control: no-store`).

5. Si se edita el script `run` directamente desde Termux, usar `sv restart`
   manualmente; no se ha habilitado el autostart. No se arranca ni detiene
   `llama-server` desde este servicio.

La base SQLite se migra automáticamente de forma versionada. Ante una base
ausente, un esquema más nuevo, permisos/errores de apertura o la falta de un
único administrador activo, el proceso termina con código distinto de cero sin
abrir el puerto `4321`. No hay endpoints HTTP de inicialización, respaldo o
restauración.

## Seguridad: leer antes de habilitar

La aplicación exige sesión local para el chat, el historial, SSE, las
herramientas MCP, los ajustes y las rutas COROS. Las contraseñas se
guardan con `scrypt` asíncrono, salt individual y formato versionado; las
sesiones usan tokens opacos de 256 bits y en SQLite solo se guarda su SHA-256.
Las cookies son `HttpOnly`, `SameSite=Lax`, `Secure` por defecto y con
`Max-Age` solo si se marca «Mantener sesión iniciada». Los POST mantienen la
validación exacta de `Host`/`Origin` existente y los intentos de login tienen
límites temporales por usuario+origen y por origen (sin confiar en
`X-Forwarded-For`).

Aun así, el tráfico HTTP de la LAN **no va cifrado**: las credenciales y la
cookie de sesión viajan en claro y pueden ser observadas por otros dispositivos
de la red. En modo LAN (`HOST=0.0.0.0`) la aplicación escucha en las interfaces
del dispositivo. No se debe usar en Wi-Fi públicas/compartidas, no se debe
abrir/reenviar el puerto en el router ni exponer a Internet. Para uso
permanente se recomienda una red local de confianza y, en una fase futura,
HTTPS mediante proxy inverso/Tailscale/WireGuard con `AUTH_COOKIE_SECURE=true`.
El servicio debe permanecer con `down` y sin autostart hasta que el usuario
acepte explícitamente este riesgo residual.

Para reducir suspensiones de Android mientras está activo, puede ejecutarse
manualmente `termux-wake-lock`; no se incluyó en `run` para no alterar el estado
global de batería/wake-lock de Termux. No se instaló ni configuró Termux:Boot.

## Termux:Boot (evaluación, no instalado)

No se instaló ni configuró `Termux:Boot`. Si más adelante se desea arranque
automático tras reiniciar Android:

1. Instalar `Termux:Boot` y abrirlo una vez para registrar su receptor de boot.
2. Habilitar el servicio (`sv-enable strands-sdk`, sin `down`).
3. Crear un script ejecutable en `~/.termux/boot/` que adquiera
   `termux-wake-lock` y arranque el daemon de termux-services, por ejemplo
   ejecutando `service-daemon start` con `PREFIX`, `SVDIR` y `LOGDIR` exportados.
   `llama-server` necesitaría su propio servicio/entrada de arranque.
4. Verificar tras un reinicio real del Moto que `runsvdir`, el servicio y el
   puerto `4321` vuelven a estar activos.

Esto queda pendiente y no se ha modificado nada de `Termux:Boot`.

## Reversión

```sh
export SVDIR="$PREFIX/var/service"
export LOGDIR="$PREFIX/var/log"
sv-disable strands-sdk
sv down strands-sdk/log
rm -rf "$SVDIR/strands-sdk"
rm -rf "$LOGDIR/sv/strands-sdk"   # opcional: elimina también los logs
```

Comprobar después que no quedan procesos ni el puerto `4321` responde. No se
tocan los servicios existentes `sshd`/`ssh-agent` ni los cambios previos del
repositorio.

La base SQLite (`~/.local/share/strands-sdk/app.sqlite3` o `STRANDS_DB_PATH`)
está fuera del repositorio y no se elimina al revertir el código: si contiene
datos reales, conservarla o moverla a un respaldo privado después de detener el
servicio. No borrar la base sin copia previa.
## Proveedores de modelos en Termux

La configuración inicial crea un proveedor `llama.cpp` para
`http://127.0.0.1:8080/v1` y un modelo `local-lfm`. Desde **Modelos** (solo
administradores) se puede probar la conexión, descubrir modelos y cambiar el
predeterminado; los proveedores de loopback o red privada no requieren
autorización externa. Un proveedor público requiere activar explícitamente la
autorización y una variable `MODEL_SECRET_*` si necesita credencial.

En el Moto G54 sigue pendiente comprobar la inferencia real contra
`llama-server` u Ollama. Las migraciones se aplican al arrancar sobre la base
existente y conservan conversaciones y proveedores ya configurados.

**Modelos → Explorar** necesita salida HTTPS a `huggingface.co` para actualizar
metadatos y, opcionalmente, a `cdn-avatars.huggingface.co` para el avatar de
una ficha. Guarda la caché junto a `STRANDS_DB_PATH` con el sufijo
`.hf-catalog.sqlite3`. `HF_CATALOG_ENABLED=false` desactiva ese acceso y
`HF_CATALOG_TTL_MINUTES` ajusta la expiración (60 minutos por defecto).
La revisión visual en Brave/Chromium se hizo en Kubuntu. En el teléfono quedan
pendientes el arranque con la base existente, la persistencia tras reiniciar,
la consulta con caché sin Internet y el consumo mientras el chat está activo.

## Catálogo MCP en Termux

La biblioteca usa `node:sqlite`, igual que autenticación, y guarda su propia
base junto a `STRANDS_DB_PATH`. Necesita salida HTTPS al
[MCP Registry oficial](https://registry.modelcontextprotocol.io/) para
actualizarse; con una caché válida puede consultarse sin esa conexión. Si
quieres desactivar la sincronización y la biblioteca, usa
`MCP_CATALOG_ENABLED=false` en el entorno privado del servicio. Las
instalaciones y las asignaciones de herramientas siguen disponibles.

La biblioteca y las pruebas MCP se validaron en Kubuntu. Sigue pendiente medir
la primera sincronización, la memoria, la batería y la ejecución STDIO en el
Moto G54. Una política STDIO controla el ejecutable, sus argumentos y su
entorno; Termux no proporciona aislamiento de CPU, RAM o descendientes del
proceso. Consulta las [políticas MCP](README.md#políticas-del-anfitrión).
