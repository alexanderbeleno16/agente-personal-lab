// Borra la memoria de la entrenadora y, si el visor está abierto, empieza una conversación nueva.
import { rmSync } from 'node:fs'

import { CorosAuth } from '../src/coros.ts'

rmSync('.strands', { recursive: true, force: true })
await fetch(new URL('/reset', new CorosAuth().redirectUrl), { method: 'POST' }).catch(() => {})
console.log('Memoria borrada')
