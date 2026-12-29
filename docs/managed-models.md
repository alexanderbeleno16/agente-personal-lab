# Modelos administrados en el servidor

Desactivados por defecto. Esta opción no modifica la instalación de llama.cpp del puerto 8080, ni su configuración, ni runit. Para experimentar usa una instancia aislada; si 8080 está ocupado, el gestor **rechaza** cargar y nunca detiene el servicio existente. Solo administra su propio proceso, en `127.0.0.1:8081`.

## Preparación local

1. Crea un directorio privado (modo `0700`) exclusivo de la cuenta del servidor y de la instancia de pruebas. Usa una ruta absoluta. No apuntes a los directorios de producción ni compartas la raíz con otro proceso. Configura la autenticación de la instancia por separado.
2. En el entorno **del proceso servidor** establece `MODEL_STORE_ENABLED=true` y `MODEL_STORE_ROOT=/ruta/privada/absoluta`. El valor exacto `true` es necesario. Ni Ajustes ni la API pueden activar la función o cambiar las rutas.
3. Para permitir también la inferencia, configura `MANAGED_LLAMA_ENABLED=true` y `MANAGED_LLAMA_EXECUTABLE=/ruta/absoluta/llama-server`. El binario y sus directorios deben estar bajo control del administrador, no de usuarios no confiables. Sin este segundo opt-in se pueden gestionar descargas, pero no cargar modelos. El binario debe ser compatible con el alias y la autenticación de la API de llama.cpp.
4. En **Modelos**, explora Hugging Face, elige un GGUF público de un solo archivo (revisión fija), inicia la descarga y consulta el progreso. El servidor descarga y verifica los bytes aunque cierres el navegador; no envía credenciales a Hugging Face. **Cancelar** detiene la transferencia y conserva los bytes parciales; puedes **Reanudar** cuando el origen y el estado del archivo lo permiten. Las descargas interrumpidas por un reinicio se recuperan como pausadas.
5. Puedes cargar un modelo desde Ajustes o elegir un modelo instalado en el chat: al enviar el primer turno, se carga si todavía no está activo. Solo se carga un modelo administrado a la vez. Mientras un turno mantiene el modelo en uso no puedes sustituirlo o descargarlo de memoria. Si la carga o la generación falla, no se cambia silenciosamente de proveedor.

El límite de almacenamiento se expresa en bytes, admite `null` (sin límite propio) y se conserva al reiniciar en la raíz administrada. Un límite menor que el espacio ya usado no borra archivos ni cancela transferencias existentes: se aplica a nuevas descargas y reanudaciones. Se muestran el tamaño del sistema de archivos, el espacio disponible, el uso de modelos y los parciales. Los GGUF directos que ya existían en la raíz son de solo lectura para esta función. Solo se pueden eliminar archivos propios no activos; no se borran conversaciones, configuraciones ni modelos preexistentes.

## API de ajustes

`GET /api/model-store` requiere sesión de administrador y devuelve `{ enabled, models, downloads, storage, runtime }`; con la función desactivada las listas están vacías. `models` contiene `id`, `name`, `bytes`, `deletable` y, cuando se conocen, `quantization` y `repoId`. `downloads` contiene `id`, `name`, `state`, `received`, `total`, `speed` (bytes por segundo), `resumable` y, si falla, `error`. Los estados emitidos actualmente son `downloading`, `paused`, `failed` y `completed`: no hay cola, y cancelar pausa una descarga reanudable. `storage` contiene `total`, `available`, `used`, `partial`, `limit`; `runtime` contiene `enabled`, `activeId`, `busy`.

`POST /api/model-store` usa la misma sesión y protección de origen que los demás ajustes. Envía `Content-Type: application/json` y exactamente una operación:

- `{ "action": "start", "repoId": "autor/modelo", "revision": "<commit de 40 caracteres>", "path": "modelo-Q4_K_M.gguf" }`
- `{ "action": "cancel" | "resume" | "load" | "unload" | "delete", "id": "<id devuelto por GET>" }`
- `{ "action": "quota", "limit": <entero de bytes o null> }`

El éxito devuelve `200 { "ok": true }`. Los errores del almacén devuelven un código estable en `{ "error": "..." }`, sin rutas locales, URL de inferencia ni claves de acceso. `start` confirma que el servidor inició o ya conoce la transferencia, no que haya terminado de descargar.
