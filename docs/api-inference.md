# Inferencia con una API compatible con OpenAI

Personal AI envía las solicitudes al proveedor desde el **servidor**, mediante
`POST <URL base>/chat/completions` con `stream: true`. El navegador recibe los
eventos del chat por SSE desde Personal AI: no se conecta al proveedor ni recibe
su clave. Esta opción usa el acceso a la **API** que habilite el proveedor; una
suscripción a su aplicación web no garantiza acceso a la API.

## Configuración

1. Define la clave en el entorno privado del proceso de Personal AI. En un
   servicio, usa el mecanismo de secretos de ese servicio y vuelve a iniciar
   el proceso para que tome el nuevo entorno. Si vas a arrancar una instancia
   de desarrollo con Bash y ya inicializaste la cuenta administradora, puedes
   cargar la clave sin escribirla en el historial de la terminal:

   ```bash
   read -rsp 'Clave de la API: ' MODEL_SECRET_OPENAI
   printf '\n'
   export MODEL_SECRET_OPENAI
   pnpm dev
   ```

2. En **Modelos → Proveedores → Añadir proveedor**, selecciona **Compatible con
   OpenAI**. Usa la URL base publicada por el proveedor, por ejemplo
   `https://api.example.com/v1` (solo ilustrativa). Incluye `/v1` si forma parte
   de la base indicada, pero no agregues `/chat/completions`. Usa HTTPS para
   destinos públicos y marca **Autorizar destinos externos** solo si confías
   en el destino y aceptas que reciba el contenido del chat. Deja el proveedor
   **Habilitado**.
3. En **Variable de entorno de la credencial**, escribe solo el nombre
   `MODEL_SECRET_OPENAI`, nunca el valor. Si el servicio local no requiere
   autenticación, deja ese campo vacío. No incluyas claves en URLs, mensajes ni
   archivos versionados.
4. En la ficha del proveedor, usa **Descubrir modelos** si el servicio expone
   `/models` bajo la URL base. Si no lo expone, usa **Añadir modelo** e ingresa
   el identificador exacto que acepta su API. Habilita también el modelo.
   **Probar conexión** consulta el catálogo; pasar esa prueba no demuestra que
   el modelo pueda generar texto ni que todas sus funciones estén disponibles.
5. Selecciona el par proveedor/modelo en el compositor del chat; no hace falta
   cambiar el modelo predeterminado. Envía un mensaje de prueba únicamente si
   aceptas compartir ese contenido y el posible costo de la llamada. El
   proveedor aplica sus propias cuotas y cobra según su plan.

## Fallos y límites

- Si la variable referenciada no está definida, el envío se rechaza antes de
  llamar al proveedor. Si la API rechaza la generación, el turno queda en error
  y el historial anterior se conserva. En ninguno de los dos casos el chat
  cambia silenciosamente al modelo predeterminado.
- Se guarda la referencia a la variable, no su valor. El servidor resuelve la
  clave y la entrega al runner para la cabecera `Authorization: Bearer …` del
  proveedor. No se reenvían las cookies de sesión de Personal AI. Se rechazan
  URLs con credenciales o redirecciones y los destinos públicos requieren
  autorización explícita.
- Se requiere Chat Completions con streaming; no alcanza con que el servicio
  tenga una API de embeddings, una API Responses u otro formato propio. Las
  herramientas, visión, parámetros y límites de contexto dependen de cada
  modelo y proveedor. Esta configuración no descarga pesos ni ejecuta un
  modelo dentro del navegador.

## Verificación local sin costo

Con Node.js 24 y las dependencias del proyecto ya instaladas, ejecuta desde la
raíz:

```bash
node --test ui/api-inference.test.ts
```

La prueba inicia una app autenticada con SQLite temporal y un servidor de
prueba en `127.0.0.1`, ambos con puertos efímeros. Usa el mismo envío que el
compositor (`POST /api/conversations`, acción `send`), el runner real y
`GET /events`. Comprueba que llegue texto antes de que el proveedor cierre el
stream, que la clave sintética viaje en la cabecera pero no se exponga en la
API, el stream ni el historial, y que ni una variable ausente ni el rechazo del
proveedor disparen una llamada al modelo predeterminado. No usa cuentas de
pago ni comprueba cuotas, compatibilidad con proveedores comerciales concretos,
herramientas, visión o inferencia en el navegador.
