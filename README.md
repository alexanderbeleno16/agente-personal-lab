<div align="center">

<img src=".github/banner.jpg" alt="La entrenadora, la fisio y el nutricionista corriendo en una pista, conectados por hilos verdes" width="100%">

# Strands Agents desde cero

**Tu propia entrenadora de running con IA, en TypeScript, conectada a tu reloj COROS.**

[![Strands Agents](https://img.shields.io/badge/Strands_Agents-SDK-22c55e?style=for-the-badge)](https://strandsagents.com)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Node.js](https://img.shields.io/badge/Node.js-24+-5FA04E?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![MCP](https://img.shields.io/badge/MCP-COROS-111111?style=for-the-badge)](https://modelcontextprotocol.io)

</div>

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
| `pnpm dev` | Abre el chat en `http://localhost:4321` |
| `pnpm reset` | Borra la memoria (`.strands/`) y empieza una conversación nueva |

## Privacidad

Tu API key (`.env`), los tokens de COROS (`.coros-auth.json`) y la memoria de la entrenadora (`.strands/`) se quedan en tu máquina: están en el `.gitignore`.

<div align="center">
<br>
<sub>Hecho con 💚 por <a href="https://midu.dev">midudev</a></sub>
</div>
