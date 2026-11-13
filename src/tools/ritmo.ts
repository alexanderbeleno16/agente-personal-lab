const KM = { '5k': 5, '10k': 10, media: 21.0975, maraton: 42.195 } as const

const formato = (segundos: number) => {
  const s = Math.round(segundos)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}
