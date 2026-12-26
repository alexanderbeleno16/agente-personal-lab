// Limitación temporal de intentos en memoria, sin bloqueos permanentes ni confianza en cabeceras de proxy.
export type RateLimitConfig = {
  maxAttempts: number
  windowMs: number
  lockMs: number
  maxIpAttempts: number
}

type Bucket = {
  failures: number[]
  lockedUntil: number
  updatedAt: number
}

const MAX_BUCKETS = 10_000

export class LoginRateLimiter {
  private buckets = new Map<string, Bucket>()
  private config: RateLimitConfig

  constructor(config: RateLimitConfig) {
    this.config = config
  }

  private prune(now: number) {
    if (this.buckets.size < MAX_BUCKETS) return
    const horizon = now - Math.max(this.config.windowMs, this.config.lockMs) * 2
    for (const [key, bucket] of this.buckets) {
      if (bucket.updatedAt < horizon && bucket.lockedUntil <= now) this.buckets.delete(key)
    }
    // Si sigue lleno, se descartan los buckets más antiguos para acotar memoria.
    while (this.buckets.size >= MAX_BUCKETS) {
      const oldest = this.buckets.keys().next().value
      if (oldest === undefined) break
      this.buckets.delete(oldest)
    }
  }

  private getBucket(key: string, now: number): Bucket {
    const bucket = this.buckets.get(key) ?? { failures: [], lockedUntil: 0, updatedAt: now }
    if (bucket.lockedUntil <= now && bucket.lockedUntil !== 0) {
      bucket.lockedUntil = 0
      bucket.failures = []
      bucket.updatedAt = now
    }
    bucket.failures = bucket.failures.filter((time) => time > now - this.config.windowMs)
    return bucket
  }

  private limited(key: string, now: number): { limited: boolean; retryAfter: number } {
    const bucket = this.buckets.get(key)
    if (!bucket) return { limited: false, retryAfter: 0 }
    if (bucket.lockedUntil > now) {
      return { limited: true, retryAfter: Math.max(1, Math.ceil((bucket.lockedUntil - now) / 1000)) }
    }
    return { limited: false, retryAfter: 0 }
  }

  check(ip: string, usernameKey: string, now: number): { limited: boolean; retryAfter: number } {
    for (const key of [`pair:${ip}:${usernameKey}`, `ip:${ip}`]) {
      const result = this.limited(key, now)
      if (result.limited) return result
    }
    return { limited: false, retryAfter: 0 }
  }

  fail(ip: string, usernameKey: string, now: number) {
    this.prune(now)
    const pairKey = `pair:${ip}:${usernameKey}`
    const ipKey = `ip:${ip}`
    const pair = this.getBucket(pairKey, now)
    pair.failures.push(now)
    pair.updatedAt = now
    if (pair.failures.length >= this.config.maxAttempts) pair.lockedUntil = now + this.config.lockMs
    this.buckets.set(pairKey, pair)
    const ipBucket = this.getBucket(ipKey, now)
    ipBucket.failures.push(now)
    ipBucket.updatedAt = now
    if (ipBucket.failures.length >= this.config.maxIpAttempts) ipBucket.lockedUntil = now + this.config.lockMs
    this.buckets.set(ipKey, ipBucket)
  }

  succeed(ip: string, usernameKey: string) {
    this.buckets.delete(`pair:${ip}:${usernameKey}`)
  }
}
