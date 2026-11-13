import { Agent, MemoryManager } from '@strands-agents/sdk'
import { OpenAIModel } from '@strands-agents/sdk/models/openai'
import { FileMemoryStore } from '@strands-agents/sdk/vended-memory-stores/file-memory-store'

import { coros } from './coros.solution.ts'
import { calcularRitmo } from './tools/ritmo.solution.ts'

// 1. El modelo: GPT-6-Luna. Lee OPENAI_API_KEY del entorno.
const model = new OpenAIModel({ modelId: 'gpt-6-luna' })

const hoy = new Date().toLocaleDateString('es-ES', { dateStyle: 'full' })
const base = `Respondes en español, corto y al grano. Hoy es ${hoy}.
Antes de opinar, mira mis datos reales de COROS.`

// 2. Dos expertos: mismo modelo y mismo MCP, cambia el prompt y qué tools ve cada uno.
//    El name y la description son lo que lee la entrenadora para decidir si les consulta.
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

// 3. Memoria: lo que la entrenadora guarda aquí sobrevive a la conversación (en .strands/memory).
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

// 4. La entrenadora: modelo + system prompt + tools. Un agente también puede ser una tool.
export const entrenadora = new Agent({
  model,
  memoryManager: memoria,
  systemPrompt: `Eres mi entrenadora de running. ${base}
Para cualquier cálculo de ritmos usa calcular_ritmo: nunca hagas las cuentas de cabeza.
Puedes crear y modificar entrenos en mi calendario de COROS, pero solo cuando te lo pida.
Si la pregunta toca nutrición o recuperación, consulta al nutricionista o a la fisio antes de responder.
Guarda en memoria lo que te cuente de mí y merezca recordarse: objetivos, carreras, molestias y preferencias.`,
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
