# Biblioteca de modelos de Hugging Face

**Modelos → Explorar** consulta el Hub público cuando se abre la biblioteca,
cuando cambia una consulta o cuando se abre una ficha. Los resultados son
referencias a repositorios, no modelos disponibles para el chat. El catálogo
usa su propia base SQLite y no modifica proveedores, conversaciones, permisos
MCP ni el modelo predeterminado.

## Búsqueda y archivos

| Acción | Consulta oficial | Alcance |
|---|---|---|
| Buscar y ordenar | `GET /api/models` | `search` busca nombres e identificadores; `author` exige la cuenta exacta. `sort` usa `downloads`, `likes`, `lastModified` o `createdAt`. `createdAt` es la fecha de publicación en el Hub, no la fecha de lanzamiento del modelo. Se piden 18 resultados y el cursor se toma del enlace `next`. |
| Filtrar | `filter`, `pipeline_tag`, `num_parameters` | GGUF, ONNX, MLC, licencias y conversación usan etiquetas del Hub. Arquitectura busca una etiqueta; familia busca la relación `base_model:` declarada para un repositorio concreto. Multimodal usa el pipeline `image-text-to-text`; otras modalidades no quedan cubiertas por ese filtro. Embeddings ofrece similitud de texto y, por separado, extracción de características. Los rangos de tamaño usan parámetros indexados, no bytes del repositorio. |
| Abrir ficha | `GET /api/models/{id}/revision/HEAD` | Campos expandidos de metadatos, licencia, arquitectura, tamaños indexados y acceso. Si falta descripción y el repositorio es público, puede leerse un extracto de hasta 8 KiB del `README.md` en esa revisión, presentado como texto. |
| Consultar archivos | `GET /api/models/{id}/tree/{sha}` y `GET /api/models/{id}/treesize/{sha}` | Hasta 32 entradas de árbol por página; tamaño de cada archivo y total del repositorio cuando el Hub lo informa o se recibió el árbol completo. Pueden ser variantes alternativas. Las extensiones, cuantizaciones y partes se identifican por nombre, sin inspeccionar pesos ni verificar integridad. |

Los filtros de Hub omiten repositorios sin etiquetas o metadatos indexados.
No se agregan páginas en segundo plano para simular una búsqueda exhaustiva.
Los tamaños, fechas y estadísticas ausentes se muestran como desconocidos.
Los identificadores se mantienen por repositorio. **Mis modelos** ofrece un
enlace a la ficha si el proveedor anunció la URL oficial del repositorio como
identificador descubierto. Es una referencia declarada: no comprueba los pesos
que cargó el proveedor ni vincula modelos por semejanza de nombre. Los repositorios privados
requieren acceso en Hugging Face; un repositorio restringido puede mostrar sus
metadatos sin conceder acceso a los archivos. La biblioteca funciona sin tokens
y no acepta licencias ni solicita permisos en nombre de la cuenta.

## Caché y red

`src/hugging-face-catalog.ts` consume [REST del Hub](https://huggingface.co/docs/hub/api).
Se verificó el contrato contra la [especificación oficial](https://huggingface.co/.well-known/openapi.json)
y el [cliente de referencia Hugging Face.js](https://huggingface.co/docs/huggingface.js/).
Usar `fetch` nativo permite controlar los cursores, peticiones condicionales y
límites sin añadir dependencias en Termux.
Hugging Face documenta 500 consultas anónimas de API por IP en una ventana de
cinco minutos, sujeto a cambios. Personal AI usa las cabeceras de cada respuesta
para respetar el límite efectivo cuando el Hub responde con HTTP 429.

| Control | Comportamiento |
|---|---|
| Persistencia | `src/model-library.ts` guarda hasta 128 entradas de 64 KiB (8 MiB máximos de contenido, además de la estructura y el journal de SQLite). Son páginas de consulta, fichas y páginas de archivos. La caché es regenerable y guarda el texto de búsqueda. |
| Revalidación | TTL inicial de 60 minutos, configurable por `HF_CATALOG_TTL_MINUTES`. Se muestran copias vencidas mientras se revalidan; la tarea periódica revisita fichas y primeras páginas recientes en tandas de hasta dos. Las páginas siguientes se revalidan al volver a consultarlas. Se usa ETag si el Hub lo proporciona. |
| Red interrumpida | Se conserva la última respuesta válida y se muestra su fecha. Una consulta sin caché informa el error. Las peticiones deduplicadas comparten trabajo; una búsqueda descartada cancela su petición si ya no le sirve a otro cliente. |
| Límites | Tres operaciones de catálogo simultáneas, dejando un cupo para consultas interactivas cuando se lanza un lote periódico; dos avatares simultáneos como máximo. Las consultas JSON tienen límite de 768 KiB y timeout de 5,5 segundos por intento. Los fallos transitorios permiten un reintento con backoff y jitter. HTTP 429 pausa las consultas conforme a [`Retry-After` o `RateLimit`](https://huggingface.co/docs/hub/rate-limits), sin repetir en bucle cuando el usuario vuelve a pedir la página. |
| Aislamiento | Rutas same-origin con sesión de administrador; actualizar usa POST protegido por la validación de origen. Las peticiones HTTPS usan destinos fijos de Hugging Face, rechazan redirecciones y no reenvían cookies, credenciales, conversación, archivos personales ni otros datos del chat. Los enlaces de paginación solo aportan el cursor validado; no se siguen como URLs. `HF_CATALOG_ENABLED=false` desactiva la salida del catálogo. |
| Contenido | Los campos y extractos se renderizan como texto; no se ejecutan scripts, plantillas ni `trust_remote_code`. El listado usa iconos locales. Al abrir una ficha, si hay avatar oficial raster en el CDN autorizado, se valida tipo, firma, dimensiones y máximo de 128 KiB. La caché en memoria guarda hasta 24 entradas, incluidas respuestas sin avatar. Nunca se sirve SVG externo. |

La API interna usa `/api/model-library` con `view=search`, `view=model&id=…`
o `view=files&id=…&revision=…`. GET consulta la caché y POST solicita una
revalidación explícita. El avatar opcional se sirve desde
`/api/model-library/avatar?author=…`. Ninguna ruta llama a endpoints de inferencia
ni a resolvers de archivos de pesos.

## Compatibilidad y etapa siguiente

`src/model-compatibility.ts` distingue el formato declarado o la extensión
observada, la arquitectura que declara el Hub, la integración del motor y la
evidencia de ejecución. Una coincidencia empieza como **Potencialmente
compatible**. **No compatible** solo indica que el formato requerido no
aparece en un árbol completo consultado. Con vistas parciales sin evidencia
queda **Compatibilidad desconocida**. **Compatible** queda reservado para una
prueba real; esta etapa no realiza ninguna.

| Motor | Señal candidata | Comprobaciones pendientes |
|---|---|---|
| [llama.cpp](https://github.com/ggml-org/llama.cpp) | GGUF | Arquitectura, cuantización, partes, versión de servidor y recursos. Ya existe el adaptador de proveedor. |
| [wllama](https://github.com/ngxson/wllama) | GGUF | Compilación del motor, soporte WASM, partes y memoria del navegador. |
| [WebLLM](https://github.com/mlc-ai/web-llm) | MLC | Archivos MLC, biblioteca WASM compilada para el modelo, WebGPU y memoria. |
| [Transformers.js](https://huggingface.co/docs/transformers.js/index) | ONNX | Arquitectura, tarea, organización de archivos, configuración/tokenizador y backend. |
| [ONNX Runtime Web](https://onnxruntime.ai/docs/tutorials/web/) | ONNX | Operadores, opset, datos externos y soporte WASM o WebGPU. |

Los motores de navegador aparecen como pendientes de integración. Las
estructuras de evaluación distinguen Moto G54, otros servidores y PC, celular
o tablet cliente; RAM, memoria GPU, espacio, WebGPU y WASM requieren medición.
El tamaño de un archivo es un dato de almacenamiento, no de memoria de
ejecución. El modelo de datos deja una referencia por repositorio, commit y
ruta de archivo, con tamaño y hashes de Git/LFS cuando el Hub los informa.
Descargar a un destino elegido, verificar integridad, informar progreso,
cancelar, reanudar, controlar cuotas y liberar recursos queda para otra etapa.
