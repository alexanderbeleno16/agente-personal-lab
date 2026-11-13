import { tool } from '@strands-agents/sdk'
import { z } from 'zod'

const KM = { '5k': 5, '10k': 10, media: 21.0975, maraton: 42.195 } as const

const formato = (segundos: number) => {
  const s = Math.round(segundos)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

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
