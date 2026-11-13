# Guion: Strands Agents desde cero (TypeScript)

Montas desde cero un agente con Strands que habla con GPT-6-Luna, usa una tool tuya y lee tus datos reales de COROS. Al final le das a tu entrenadora dos expertos a los que consultar (nutricionista y fisio), le pides que te programe un entreno y le pones memoria.

**La idea que tiene que quedar:** un agente es un modelo dentro de un loop que decide qué tools usar. Strands te da el loop; tú pones el modelo, el prompt y las tools.

| | |
|---|---|
| Duración | ~15 min |
| Lo que escribes | `src/agent.ts`, `src/tools/ritmo.ts` y el final de `src/coros.ts` |
| Lo que ya está hecho | el chat (`ui/`) y el OAuth de COROS (la clase `CorosAuth`) |
| Chuleta | cada fichero tiene su `*.solution.ts` al lado |

## Cómo leer este guion

Cada bloque sigue el mismo orden: lo que se ve, lo que haces y lo que dices.

| Marca | Qué es |
|---|---|
| **Pantalla** | Lo que tiene que estar a la vista |
| **Haz** / **Escribe** | Acciones y código |
| **Pregunta en el chat** | Texto para pegar tal cual en el chat (bloque de código, para copiarlo) |
| **Di** | Lo que dices, en cita. Está escrito para decirlo casi literal, pero con tus palabras: lo que no puede faltar es la **Idea clave** del bloque |
| *[entre corchetes]* | Acotación dentro de lo que dices: qué señalar o cuándo hacer una pausa |
| **Puente** | La frase que te lleva al bloque siguiente |
| **Si falla** | Qué decir si el modelo hace otra cosa |

El texto hablado suma unas 1.900 palabras: cabe en 15 minutos contando lo que tardas en escribir. Si vas justo, recorta los «Di (mientras escribes)», nunca las ideas clave.

## Cómo funciona el proyecto

- `pnpm dev` abre el chat en `http://localhost:4321`.
- El chat habla con el agente que **exportas** en `src/agent.ts` con el nombre `entrenadora`. Mientras no exista, pone «Exporta `entrenadora` en src/agent.ts».
- Si la entrenadora consulta a otro agente llamado `nutricionista` o `fisio`, su retrato aparece dentro de la conversación, con lo que le pregunta, las tools que usa y lo que contesta (pulsa el texto para verlo entero).
- A la izquierda hay cinco pasos: Agente, Tool propia, MCP de COROS, Expertos y Memoria. Cada uno se pone en verde al guardar, cuando la entrenadora ya tiene esa pieza; el recién completado parpadea un momento.
- Cada vez que guardas un fichero de `src/`, los agentes se reinician y **la conversación se borra**. Guarda antes de preguntar, no después.
- Arriba a la izquierda cambias entre `agent.ts` (el tuyo) y `agent.solution.ts` (el resuelto).
- Debajo de cada respuesta hay una línea tipo `2 vueltas · 2 tools · endTurn`. Al pulsarla se ve la traza de mensajes del loop.

## Antes de grabar

1. Comprueba que `.env` tiene tu `OPENAI_API_KEY`.
2. Lanza `pnpm dev` (si ya lo tenías abierto, reinícialo para que coja la última versión del chat) y abre `http://localhost:4321/solution`.
3. Si aparece «Conectar COROS», púlsalo y autoriza. Tiene que acabar saliendo «Desconectar COROS» arriba a la derecha.
4. Haz un ensayo completo en `/solution` con las preguntas de este guion. El modelo puede elegir otras tools u otro orden: ajusta lo que dices a lo que salga.
5. Deja los ficheros en su punto de partida:
   - `src/agent.ts` vacío.
   - `src/tools/ritmo.ts` solo con `KM` y `formato`.
   - `src/coros.ts` sin el `export const coros` del final.
6. Oculta `.env` y `.coros-auth.json` en el explorador del editor, y los `*.solution.ts` si no quieres que se vean.
7. Ten lista la slide del agent loop para el Bloque 1 (no está en el proyecto).
8. Ejecuta `pnpm reset` para que la entrenadora empiece sin recuerdos de los ensayos. Borra `.strands/` y reinicia la conversación del visor.
9. Abre `http://localhost:4321`: los cinco pasos de la izquierda tienen que estar apagados y debe poner «Exporta `entrenadora` en src/agent.ts».
10. Borra en la app de COROS los entrenos de prueba que hayas creado ensayando: desde el agente no se pueden eliminar.
11. Ten las preguntas del chat a mano para pegarlas (están todas en este guion en bloques de código): escribirlas en directo se come tiempo.

## Escaleta

| Tiempo | Bloque | En pantalla | Resultado |
|---|---|---|---|
| 0:00–0:40 | 0. Hook | Chat en `/solution` | Ganas de ver cómo se hace |
| 0:40–2:00 | 1. Qué es un agente | Slide del loop | Modelo + harness = agente |
| 2:00–3:30 | 2. Primer agente | `src/agent.ts` + chat | La entrenadora responde, sin tools |
| 3:30–5:15 | 3. Tool propia | `src/tools/ritmo.ts` | Calcula ritmos sin inventar |
| 5:15–7:30 | 4. MCP de COROS | `src/coros.ts` + chat | Lee tus entrenos reales |
| 7:30–8:45 | 5. El loop por dentro | Traza en el chat | Se ven las vueltas del loop |
| 8:45–11:45 | 6. Agentes como tools y un agente que actúa | `src/agent.ts` + chat | La entrenadora consulta a dos expertos y crea un entreno |
| 11:45–13:45 | 7. Memoria | `src/agent.ts` + chat | Recuerda lo que le contaste en otra conversación |
| 13:45–15:00 | 8. Cierre | `src/agent.ts` entero | CTA |

## Mientras el modelo piensa

Las respuestas tardan unos segundos, sobre todo cuando hay MCP o expertos. No te quedes callado ni lo cortes en edición: narra lo que va saliendo.

> Fíjate en lo que está haciendo, que esto no lo he programado yo…

> Ahí está: ha pedido la tool. Ahora Strands la ejecuta y le devuelve el resultado.

> Mientras responde, mira aquí abajo: nos dice cuántas vueltas ha dado al loop y cuántas tools ha usado.

---

## Bloque 0 — Hook (0:00–0:40)

**Idea clave:** esto es un agente de verdad, usa datos reales, y lo vamos a construir desde cero.

**Pantalla:** el chat en `/solution`, con la pregunta ya pegada y sin enviar.

**Haz:** envía la pregunta nada más empezar y habla encima mientras trabaja. Que se vea cómo llama a las tools, consulta al nutricionista y a la fisio, y responde.

**Pregunta en el chat:**

```text
El domingo corro el Maratón de Valencia y quiero bajar de 2:55. ¿A qué ritmo voy, qué desayuno y cómo llego de recuperación?
```

**Di (mientras trabaja):**

> Mira esto. El domingo corro el Maratón de Valencia y le acabo de preguntar a mi entrenadora a qué ritmo tengo que ir, qué desayuno y cómo llego de recuperación.
>
> Y fíjate, porque no se lo está inventando. *[señala las tools según aparecen]* Se va a mi reloj COROS y mira mis datos reales. Calcula el ritmo exacto. Le pregunta a un nutricionista. Le pregunta a una fisio. Y con todo eso, me responde.
>
> Esto es un agente de IA y está hecho con muy poquito TypeScript. Lo he montado con Strands, el SDK de agentes open source de AWS. Y en este vídeo lo vamos a construir desde cero: el agente, una tool propia, un MCP, varios agentes trabajando juntos y memoria.

**Haz:** vuelve a la pestaña `agent.ts`: tiene que salir «Exporta `entrenadora` en src/agent.ts».

**Puente:**

> Ahora mismo no hay nada: el fichero está vacío. Pero antes de escribir la primera línea, necesito que tengas clara una cosa.

## Bloque 1 — Qué es un agente (0:40–2:00)

**Idea clave:** modelo + harness = agente, y el corazón del harness es un loop.

**Pantalla:** la slide del loop.

**Di:**

> ¿Qué es exactamente un agente? Empecemos por lo que no es. Un modelo, por sí solo, es stateless: le entra texto, le sale texto y se olvida. No puede mirar mi reloj, no puede ejecutar código, no puede hacer nada fuera de generar texto.
>
> Un agente es ese mismo modelo, pero metido dentro de un sistema que sí puede hacer cosas. A ese sistema Strands lo llama *harness*. Modelo más harness, igual a agente.
>
> *[señala el loop en la slide]* Y el corazón de ese sistema es este loop. El modelo recibe el contexto y la lista de tools que tiene disponibles. Y decide: ¿necesito alguna? Si la necesita, la pide. El harness la ejecuta y le devuelve el resultado. Y otra vuelta. Y otra. Hasta que el modelo responde sin pedir nada más.
>
> La filosofía de Strands es *let the model drive*, deja que el modelo conduzca. Tú defines las tools y los límites; el camino lo decide el modelo.

**Puente:**

> Quédate con este dibujo, porque dentro de un rato lo vamos a ver con datos reales. Vamos al código.

## Bloque 2 — Primer agente (2:00–3:30)

**Idea clave:** un modelo y un `Agent` ya son un agente con su loop; lo que le falta son tools.

**Pantalla:** `package.json` un momento, para enseñar las dependencias.

**Di:**

> El proyecto tiene cuatro dependencias: el SDK de Strands, Zod para los schemas de las tools, el cliente de OpenAI y el de MCP.
>
> Por defecto Strands tira de Amazon Bedrock, pero funciona con OpenAI, Anthropic, Google y más: cambiar de proveedor es cambiar una línea. Hoy voy a usar GPT-6-Luna. Y fíjate que no hay build: Node ejecuta TypeScript directamente.

**Escribe** `src/agent.ts`:

```ts
import { Agent } from '@strands-agents/sdk'
import { OpenAIModel } from '@strands-agents/sdk/models/openai'

const model = new OpenAIModel({ modelId: 'gpt-6-luna' })

export const entrenadora = new Agent({ model })
```

**Di (mientras escribes):**

> Importo `Agent` del SDK y el modelo de OpenAI. Creo el modelo, diciéndole cuál quiero… y creo el agente pasándole ese modelo. Lo exporto con el nombre `entrenadora`, que es lo que está esperando el chat. Y ya está. Guardo.

**Haz:** guarda. En el chat aparece la entrenadora y a la izquierda se marca **Agente**.

**Pregunta en el chat:**

```text
¿A qué ritmo por km hay que ir para bajar de 2:55 en un maratón?
```

**Di (cuando responda):**

> Pues ya tenemos un agente. Un modelo y un `Agent`, nada más. Tiene su loop, aunque todavía no tiene ninguna tool. *[señala la línea de debajo de la respuesta]* Mira aquí abajo: una vuelta, cero tools.
>
> Me da un ritmo, sí. Pero lo ha calculado de cabeza, y los modelos son malos con las cuentas. A veces aciertan y a veces no, y yo no quiero jugarme un maratón a eso.

**Puente:**

> Y no es culpa del modelo: le falta una herramienta. Vamos a dársela.

## Bloque 3 — Tool propia (3:30–5:15)

**Idea clave:** una tool es código tuyo con una descripción; la descripción es prompt y el schema es el contrato.

**Pantalla:** `src/tools/ritmo.ts`. Ya tiene `KM` y `formato`, que son código normal.

**Di (al abrir el fichero):**

> Aquí ya tengo dos cosas que son JavaScript de toda la vida: los kilómetros de cada distancia y una función que formatea segundos. Nada de IA. Ahora lo convierto en una tool.

**Escribe** los imports arriba y la tool debajo:

```ts
import { tool } from '@strands-agents/sdk'
import { z } from 'zod'

// ... KM y formato ya están ...

export const calcularRitmo = tool({
  name: 'calcular_ritmo',
  description:
    'Calcula el ritmo por kilómetro necesario para acabar una carrera en un tiempo objetivo, ' +
    'y los tiempos de paso por los puntos intermedios.',
  inputSchema: z.object({
    distancia: z.enum(['5k', '10k', 'media', 'maraton']).describe('Distancia de la carrera'),
    tiempoObjetivo: z
      .string()
      .regex(/^\d{1,2}:\d{2}:\d{2}$/)
      .describe('Tiempo objetivo en formato h:mm:ss, por ejemplo 2:55:00'),
  }),
  callback: ({ distancia, tiempoObjetivo }) => {
    const [h, m, s] = tiempoObjetivo.split(':').map(Number)
    const total = h * 3600 + m * 60 + s
    const ritmo = total / KM[distancia]

    const pasos = Object.entries(KM)
      .filter(([, km]) => km < KM[distancia])
      .map(([nombre, km]) => `${nombre}: ${formato(ritmo * km)}`)

    return `Ritmo: ${formato(ritmo)} /km. Pasos: ${pasos.join(' · ') || 'ninguno'}`
  },
})
```

**Di (mientras escribes, una frase por cada parte):**

> Una tool son cuatro cosas.
>
> *[al escribir `name`]* El nombre.
>
> *[al escribir `description`]* La descripción. Esto es lo que lee el modelo para decidir cuándo usarla, así que esto es prompt. Cuídalo igual que cuidas un prompt.
>
> *[al escribir `inputSchema`]* El schema de entrada, con Zod. Este es el contrato: Strands valida los datos antes de ejecutar nada, así que el modelo no puede llamarla con una distancia que no existe ni con un tiempo mal formateado.
>
> *[al escribir `callback`]* Y el callback, que es TypeScript normal y corriente, con los tipos inferidos del schema. Paso el tiempo a segundos, lo divido entre los kilómetros y devuelvo el ritmo con los tiempos de paso.

**Escribe** en `src/agent.ts` el import, el prompt y la tool:

```ts
import { calcularRitmo } from './tools/ritmo.ts'

export const entrenadora = new Agent({
  model,
  systemPrompt: `Eres mi entrenadora de running. Respondes en español, corto y al grano.
Para cualquier cálculo de ritmos usa calcular_ritmo: nunca hagas las cuentas de cabeza.`,
  tools: [calcularRitmo],
})
```

**Di (mientras escribes):**

> Ahora se la doy al agente. Importo la tool, la meto en el array de `tools`, y aprovecho para ponerle un system prompt: quién es, cómo responde, y que para calcular ritmos use la tool y no haga las cuentas de cabeza.

**Haz:** guarda (se marca **Tool propia**) y repite la pregunta del Bloque 2. Tiene que salir `calcular_ritmo` en verde y la respuesta con **4:09 /km** y paso por la media en **1:27:30**.

**Pregunta en el chat:**

```text
¿A qué ritmo por km hay que ir para bajar de 2:55 en un maratón?
```

**Di (cuando responda):**

> La misma pregunta de antes. *[señala `calcular_ritmo`]* Y mira: ahora el modelo no calcula. Decide que necesita la tool, la llama con maratón y 2:55:00, y usa el resultado. Cuatro cero nueve el kilómetro, y la media en una hora veintisiete y medio.
>
> *[señala la línea de debajo]* Dos vueltas, una tool. En la primera vuelta pide la tool; en la segunda lee el resultado y responde. Es el loop del dibujo.

**Si falla:** si responde sin llamar a la tool, dilo tal cual («aquí ha decidido no usarla, por eso el prompt importa») y repite la pregunta.

**Puente:**

> Calcular ritmos está muy bien, pero esto se lo diría a cualquiera. Una entrenadora de verdad tiene que conocerme a mí.

## Bloque 4 — MCP de COROS (5:15–7:30)

**Idea clave:** un MCP entra en el array de tools como una más; y cuantas menos tools le des, mejor.

**Di:**

> Y mis datos están en mi reloj. COROS tiene un servidor MCP oficial con mis actividades, mi carga de entrenamiento y mi recuperación. MCP es el estándar para conectar tools externas a un agente, y Strands lo soporta de serie.

**Pantalla:** `src/coros.ts`, con la clase `CorosAuth` plegada.

**Escribe** el import arriba y esto al final:

```ts
import { McpClient } from '@strands-agents/sdk'

export const coros = (tools: string[]) =>
  new McpClient({
    url: COROS_MCP_URL,
    authProvider: new CorosAuth(),
    toolFilters: { allowed: tools },
  })
```

**Di (mientras escribes):**

> Creo un `McpClient` con la URL del servidor. Como accede a mis datos, pide login con OAuth. Eso es fontanería estándar de MCP, no de Strands, y la tengo aquí arriba plegada para no aburrirte.
>
> Y esto es lo importante: `toolFilters`. COROS expone más de treinta tools. Cada tool ocupa contexto, y cada tool es una opción más para que el modelo se equivoque. Así que le voy a dar solo las que necesita. Por eso lo hago función: le paso la lista de tools permitidas.

**Escribe** en `src/agent.ts`:

```ts
import { coros } from './coros.ts'

export const entrenadora = new Agent({
  model,
  systemPrompt: `Eres mi entrenadora de running. Respondes en español, corto y al grano.
Antes de opinar, mira mis datos reales de COROS.
Para cualquier cálculo de ritmos usa calcular_ritmo: nunca hagas las cuentas de cabeza.`,
  tools: [
    coros(['querySportRecords', 'queryFitnessAssessmentOverview', 'queryTrainingLoadAssessment']),
    calcularRitmo,
  ],
})
```

**Di (mientras escribes):**

> En el agente, una línea más en el prompt: antes de opinar, mira mis datos reales. Y en las tools, el cliente de COROS con tres tools: mis actividades, mi estado de forma y mi carga de entrenamiento. Va en el mismo array, al lado de la mía.

**Haz:** guarda (se marca **MCP de COROS**).

**Opcional, para enseñar el login:** antes de preguntar pulsa «Desconectar COROS». La respuesta será el enlace «Conectar COROS»; autoriza y repite la pregunta.

**Pregunta en el chat:**

```text
Quiero bajar de 2:55 en el Maratón de Valencia. ¿A qué ritmo tengo que ir y cómo me ves según mis últimos entrenos?
```

**Di (mientras trabaja y cuando responda):**

> *[señala las tools según aparecen]* Ahí va. Está pidiendo mis entrenos a COROS… mi carga… y calcula el ritmo con mi tool.
>
> Fíjate en dos cosas. La primera: para el modelo no hay ninguna diferencia entre una tool mía y una de un MCP. Strands se conecta en el primer uso, le enseña las tools y ya.
>
> La segunda: mira el orden de las llamadas. Eso no lo he programado yo. No hay ningún `if`, ningún flujo. Lo ha decidido el modelo dentro del loop.
>
> *[lee una frase de la respuesta que cite un dato tuyo real]* Y esto ya no es una respuesta genérica: son mis entrenos.

**Si falla:** si sale «Conectar COROS» sin haberlo buscado, autoriza y di «es el login de OAuth, se hace una vez». Si solo llama a una tool de COROS, vale igual: comenta la que haya salido.

**Puente:**

> Te dije que íbamos a ver el dibujo del principio con datos reales. Pues está aquí mismo.

## Bloque 5 — El loop por dentro (7:30–8:45)

**Idea clave:** la traza de mensajes es el loop; los resultados de las tools son contexto.

**Haz:** pulsa la línea de debajo de la respuesta (`N vueltas · N tools · endTurn`). Se despliega algo así; lo real depende de lo que decida el modelo:

```
user       textBlock
assistant  toolUseBlock, toolUseBlock
user       toolResultBlock, toolResultBlock
assistant  textBlock
```

**Di (señalando cada línea):**

> Esto es lo que ha pasado de verdad. Sale de `agent.messages`, y es lo primero que tienes que mirar cuando un agente hace algo raro.
>
> *[primera línea]* Mi pregunta. *[segunda]* El modelo contesta, pero no con texto: pide tools. *[tercera]* Strands las ejecuta y le devuelve los resultados. *[cuarta]* Y el modelo responde con texto. El `stopReason` es `endTurn`: ha decidido él solo que ya ha terminado.
>
> Y un detalle que explica muchas cosas. *[señala la línea del `toolResultBlock`]* Los resultados de las tools vuelven como mensajes de rol `user`. Para el modelo son contexto nuevo, igual que lo que escribo yo.
>
> Por eso un agente con tools que devuelven mucho texto se come la ventana de contexto. Y por eso antes le he filtrado las tools de COROS: no es manía, es que todo esto ocupa.

**Si falla:** si la traza tiene más vueltas de las del ejemplo, mejor: «aquí ha dado tres vueltas, porque después de ver mis entrenos ha decidido pedir algo más».

**Puente:**

> Vale, ya sabemos cómo funciona un agente por dentro. Ahora vamos a ponerle compañía.

## Bloque 6 — Agentes como tools y un agente que actúa (8:45–11:45)

**Idea clave:** un agente puede ser la tool de otro agente; y un agente no solo lee, también actúa.

**Di:**

> Mi entrenadora sabe de correr, pero no de nutrición ni de lesiones. Podría meterlo todo en su prompt, pero piensa en lo que hemos dicho: un agente es un modelo, un prompt y unas tools. Entonces otro experto es otro prompt y otras tools. Y en Strands, un agente puede ser una tool de otro agente.

**Escribe** en `src/agent.ts`. Primero saca lo común, encima de la entrenadora:

```ts
const hoy = new Date().toLocaleDateString('es-ES', { dateStyle: 'full' })
const base = `Respondes en español, corto y al grano. Hoy es ${hoy}.
Antes de opinar, mira mis datos reales de COROS.`
```

**Di (mientras escribes):**

> Primero saco lo que van a compartir los tres: que respondan en español, corto, y que miren mis datos. Y le digo qué día es hoy, porque el modelo no lo sabe y ahora va a tener que tocar mi calendario.

**Escribe** los dos expertos, también **encima** de la entrenadora. No llevan `export`: nadie habla con ellos directamente.

```ts
const nutricionista = new Agent({
  name: 'nutricionista',
  description: 'Nutricionista deportivo. Consúltale sobre comida, hidratación, geles y peso.',
  model,
  systemPrompt: `Eres mi nutricionista deportivo. Te consulta mi entrenadora. ${base}
Ajusta las cantidades a mi peso, a lo que gasto y a lo que tengo planificado.`,
  tools: [coros(['queryUserInfo', 'queryDailyHealthData', 'querySportRecords', 'queryTrainingSchedule'])],
})

const fisio = new Agent({
  name: 'fisio',
  description: 'Fisioterapeuta. Consúltale sobre recuperación, sueño, molestias y riesgo de lesión.',
  model,
  systemPrompt: `Eres mi fisioterapeuta. Te consulta mi entrenadora. ${base}
Fíjate en la recuperación, el sueño y la carga para prevenir lesiones. No diagnosticas: si algo pinta mal, me mandas a consulta.`,
  tools: [
    coros(['queryRecoveryStatus', 'querySleepOverview', 'querySleepHrv', 'queryRestingHeartRate', 'queryTrainingLoadAssessment']),
  ],
})
```

**Di (mientras escribes):**

> El nutricionista es un `Agent` como el de antes, con dos cosas nuevas: `name` y `description`. Son para el experto lo mismo que para una tool: lo que va a leer la entrenadora para decidir si le consulta. Otra vez, esto es prompt.
>
> Tiene su propio system prompt y sus propias tools de COROS: mi peso, mi salud diaria, mis actividades y lo que tengo planificado.
>
> Y la fisio, igual, pero con otras: recuperación, sueño, variabilidad cardíaca, pulso en reposo y carga. Y un límite en el prompt: no diagnostica; si algo pinta mal, me manda a consulta.
>
> No llevan `export`, porque yo no voy a hablar con ellos. Solo con la entrenadora.

**Escribe** el cambio en la entrenadora: usa `base`, puede tocar tu calendario y tiene a los dos expertos en sus tools.

```ts
export const entrenadora = new Agent({
  model,
  systemPrompt: `Eres mi entrenadora de running. ${base}
Para cualquier cálculo de ritmos usa calcular_ritmo: nunca hagas las cuentas de cabeza.
Puedes crear y modificar entrenos en mi calendario de COROS, pero solo cuando te lo pida.
Si la pregunta toca nutrición o recuperación, consulta al nutricionista o a la fisio antes de responder.`,
  tools: [
    coros([
      'querySportRecords',
      'queryFitnessAssessmentOverview',
      'queryTrainingLoadAssessment',
      'queryTrainingSchedule',
      'createScheduledWorkout',
      'queryScheduledWorkoutDetails',
      'updateScheduledWorkout',
    ]),
    calcularRitmo,
    nutricionista,
    fisio,
  ],
})
```

**Di (mientras escribes):**

> Y ahora la entrenadora. Le doy más tools de COROS, y ojo, que estas ya no son solo de leer: puede crear y modificar entrenos en mi calendario. Por eso le digo en el prompt que solo cuando yo se lo pida.
>
> Y aquí está la gracia: *[al añadir `nutricionista` y `fisio`]* los agentes van tal cual en el array de tools. Strands los envuelve como una tool que recibe un texto y devuelve la respuesta.
>
> Fíjate también en que cada uno ve solo sus tools. La fisio no puede tocar mi calendario porque no tiene esa tool, no porque se lo haya pedido por favor en el prompt.

**Haz:** guarda (se marca **Expertos**) y haz las tres preguntas, una a una.

**Pregunta 1 en el chat** (no aparece ningún experto: no hacen falta):

```text
¿A qué ritmo voy para bajar de 2:55?
```

**Di:**

> Empiezo con una fácil. Calcula el ritmo y ya. No ha llamado a ningún experto, porque no le hacen falta. Tener la tool no significa usarla: decide el modelo.

**Pregunta 2 en el chat** (aparecen el nutricionista y la fisio, cada uno con sus tools):

```text
El domingo corro el maratón. ¿Qué desayuno, cuántos geles llevo y cómo voy de recuperación?
```

**Di (mientras trabaja y cuando responda):**

> Ahora sí. *[cuando aparezcan los retratos]* Ahí están: el nutricionista y la fisio. Yo solo hablo con la entrenadora; ella decide a quién preguntar y qué preguntarle.
>
> *[señala el texto gris de un experto]* Este texto gris es el encargo que le ha escrito ella al experto. Esa pregunta no la he escrito yo.
>
> *[señala las tools del experto]* Y cada experto tiene su propio loop: recibe el encargo, usa sus tools de COROS y contesta. *[pulsa el texto de un experto para ver su respuesta completa]* Esta es su respuesta entera. Para la entrenadora es un resultado de tool más, y con eso monta la respuesta final.

**Pregunta 3 en el chat** (llama a `createScheduledWorkout`):

```text
Ponme para mañana un rodaje suave de 40 minutos.
```

**Di (cuando responda):**

> Y la última. *[señala `createScheduledWorkout`]* Ha llamado a la tool de crear entreno. *[enseña el entreno en la app de COROS o en el reloj]* Y aquí lo tengo, en mi reloj. Un entreno real, en mi cuenta.
>
> Ya no solo lee: actúa. Esa es la diferencia entre un chatbot y un agente.
>
> Y por eso las tools que escriben hay que darlas con cuidado. Aquí lo he resuelto con una línea en el prompt; en producción eso se hace con hooks, que te dejan interceptar la llamada antes de que se ejecute.

**Ojo:** COROS no deja eliminar entrenos por MCP. Si le pides que borre uno, te mandará a la app. Puedes usarlo como ejemplo de que el agente solo puede hacer lo que sus tools permiten.

**Si falla:** si en la pregunta 2 solo consulta a un experto, dilo («ha decidido que con la fisio le basta») y pregunta por lo que falte. Si en la 3 pregunta antes de crear el entreno, contesta «sí, créalo»: sirve para enseñar que es prudente con las tools que escriben.

**Puente:**

> Todo esto está muy bien, pero tiene un problema bastante gordo. Te lo enseño.

## Bloque 7 — Memoria (11:45–13:45)

**Idea clave:** la memoria no cambia el modelo ni el loop: cambia lo que entra en el contexto.

**Haz (para enseñar el problema):** dile algo, guarda el fichero y pregúntale por ello. No lo sabe.

**Pregunta en el chat** (primero una, guardas `agent.ts`, y luego la otra):

```text
Me molesta el sóleo izquierdo cuando paso de 30 km.
```

```text
¿Qué molestia te conté que tenía?
```

**Di:**

> Le cuento que me molesta el sóleo. Guardo el fichero, que es lo mismo que reiniciar… y le pregunto. *[cuando responda]* No tiene ni idea.
>
> Normal: la conversación vive en `agent.messages` y nada más. Se reinicia el proceso y se pierde. Y una entrenadora de verdad se acuerda de ti.

**Escribe** en `src/agent.ts`. Los imports:

```ts
import { Agent, MemoryManager } from '@strands-agents/sdk'
import { FileMemoryStore } from '@strands-agents/sdk/vended-memory-stores/file-memory-store'
```

La memoria, encima de la entrenadora:

```ts
const memoria = new MemoryManager({
  stores: [
    new FileMemoryStore({
      name: 'corredor',
      description: 'Lo que sé de mí como corredor: objetivos, carreras, molestias y preferencias.',
      writable: true,
    }),
  ],
  addToolConfig: true,
})
```

**Di (mientras escribes):**

> Strands trae un `MemoryManager`, al que le doy uno o varios stores. Este es el más sencillo: guarda ficheros markdown en una carpeta del proyecto. En producción lo cambias por uno en la nube, por ejemplo una Knowledge Base de Bedrock, y el agente ni se entera.
>
> Le pongo nombre y descripción, que otra vez es lo que lee el modelo, y lo marco como `writable`.
>
> Con `addToolConfig` a `true` le doy al agente una tool, `add_memory`, para guardar. Buscar, con `search_memory`, ya viene activado.

**Escribe** en la entrenadora una propiedad y una línea más de prompt:

```ts
export const entrenadora = new Agent({
  model,
  memoryManager: memoria,
  systemPrompt: `...
Guarda en memoria lo que te cuente de mí y merezca recordarse: objetivos, carreras, molestias y preferencias.`,
  tools: [ /* igual que antes */ ],
})
```

**Di (mientras escribes):**

> Y en la entrenadora, dos cosas: le paso el `memoryManager` y le digo en el prompt qué merece guardarse. Objetivos, carreras, molestias y preferencias. No quiero que apunte cada cosa que le diga.

**Haz:** guarda (se marca **Memoria**: ya están los cinco).

**Pregunta en el chat:**

```text
Apunta esto: mi objetivo es bajar de 2:55 en el Maratón de Valencia y me molesta el sóleo izquierdo cuando paso de 30 km.
```

**Haz:** tiene que salir `add_memory` en verde. Enseña la carpeta `.strands/memory/corredor/` en el editor: hay un markdown por recuerdo.

**Di:**

> *[señala `add_memory`]* Ha llamado a `add_memory`. *[abre la carpeta en el editor]* Y aquí está: un markdown por recuerdo. Sin magia, lo puedes abrir y leer.
>
> Ahora la prueba de fuego. Guardo otra vez para reiniciar: conversación vacía, cero mensajes.

**Haz:** guarda otra vez el fichero para reiniciar la conversación (el chat se vacía).

**Pregunta en el chat:**

```text
¿Qué molestia te conté que tenía?
```

**Di (cuando responda):**

> Y lo sabe. Y mira aquí abajo: no ha llamado a ninguna tool. Strands ha buscado los recuerdos relevantes para esta pregunta y se los ha metido en el contexto antes de llamar al modelo. No depende de que el modelo se acuerde de buscar.
>
> Así que la memoria es otra pieza del harness. No cambia el modelo ni cambia el loop: cambia lo que entra en el contexto.

**Si falla:** si llama a `search_memory` antes de responder, también vale: «aquí además ha querido buscar él por su cuenta». Si no guarda el recuerdo, repite la frase empezando por «Apunta esto».

**Puente:**

> Y con esto, mira todo lo que tenemos.

## Bloque 8 — Cierre (13:45–15:00)

**Idea clave:** todo es el mismo patrón (modelo + prompt + tools dentro de un loop) y cabe en un fichero.

**Pantalla:** `src/agent.ts` entero y después `strands.midu.run`.

**Di (recorriendo el fichero de arriba abajo):**

> Este es el fichero entero. *[señala cada pieza]* Un modelo. Una tool mía. Un MCP con mis datos reales. Dos agentes usados como tools. Y memoria. Los cinco pasos, en verde.
>
> Y fíjate en lo que no he escrito: el loop, la ejecución de las tools, la validación con Zod, la conexión MCP. Todo eso lo pone Strands. Yo he puesto el modelo, los prompts y las tools.
>
> Esto es solo el principio. Quedan los hooks para poner guardarraíles, las sesiones para retomar una conversación, patrones multiagente más complejos, y desplegarlo en AWS con Bedrock AgentCore o con Lambda.
>
> *[cambia a `strands.midu.run`]* Todo eso está en midu.run, mi coach de running, que tiene el código abierto. Te dejo los enlaces en la descripción.
>
> Y dime en los comentarios de qué parte quieres vídeo: hooks, multiagente, despliegue… lo que más pidáis es lo siguiente que grabo. ¡Nos vemos!

**Descripción del vídeo:**

- Strands Agents: strandsagents.com
- Código de midu.run: github.com/midudev/strands-midu-demo
- Código de este vídeo: pendiente

## Pendientes

- [ ] Subir el código a un repo y poner el enlace en la descripción.
- [ ] Si sale `strands.midu.run` en el cierre, comprobar que tiene el verde de Strands (`#00CC60`).
- [ ] AWS revisará el borrador. El Bloque 2 ya dice que Bedrock es el proveedor por defecto y que cambiar de proveedor es una línea.
- [ ] Preparar la slide del agent loop del Bloque 1.
