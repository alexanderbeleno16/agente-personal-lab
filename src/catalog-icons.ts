import { lookup } from 'node:dns/promises'
import { request } from 'node:https'
import { isIPv4 } from 'node:net'
import type { McpCatalog } from './mcp-catalog.ts'

function publicIPv4(address: string) {
  if (!isIPv4(address)) return false
  const [a, b, c] = address.split('.').map(Number)
  return a > 0 && a < 224 && ![10, 127].includes(a)
    && !(a === 100 && b >= 64 && b < 128)
    && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31)
    && !(a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99)))
    && !(a === 198 && [18, 19, 51].includes(b)) && !(a === 203 && b === 0)
}

export function imageType(data: Buffer) {
  const bounded = (width: number, height: number) => width > 0 && height > 0 && width <= 1024 && height <= 1024
  if (data.length >= 33 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    data.toString('latin1', 12, 16) === 'IHDR' && bounded(data.readUInt32BE(16), data.readUInt32BE(20))) return 'image/png'
  if (data[0] === 255 && data[1] === 216) {
    let offset = 2
    while (offset + 9 <= data.length && data[offset] === 255) {
      const marker = data[offset + 1]
      const length = data.readUInt16BE(offset + 2)
      if (length < 2 || offset + 2 + length > data.length || marker === 0xda) break
      if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 7 &&
        bounded(data.readUInt16BE(offset + 7), data.readUInt16BE(offset + 5))) return 'image/jpeg'
      offset += 2 + length
    }
  }
  if (data.length >= 30 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') {
    const format = data.toString('latin1', 12, 16)
    if (format === 'VP8X' && (data[20] & 2) === 0 &&
      bounded(1 + data.readUIntLE(24, 3), 1 + data.readUIntLE(27, 3))) return 'image/webp'
    if (format === 'VP8 ' && data.subarray(23, 26).equals(Buffer.from([0x9d, 1, 0x2a])) &&
      bounded(data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff)) return 'image/webp'
    if (format === 'VP8L' && data[20] === 0x2f) {
      const size = data.readUInt32LE(21)
      if (bounded(1 + (size & 0x3fff), 1 + ((size >>> 14) & 0x3fff))) return 'image/webp'
    }
  }
  return ''
}

export class CatalogIcons {
  private pending = new Map<string, Promise<{ media: string; data: Uint8Array } | undefined>>()
  private queue: Array<() => void> = []
  private downloading = 0
  private failures = new Map<string, number>()
  private stop = new AbortController()
  private catalog: McpCatalog
  constructor(catalog: McpCatalog) { this.catalog = catalog }

  async get(name: string) {
    if (this.stop.signal.aborted) return
    const url = this.catalog.iconUrl(name)
    if (!url) return
    const cached = this.catalog.getIcon(url)
    if (cached) return cached
    const active = this.pending.get(url)
    if (active) return active
    if (this.pending.size >= 32 || (this.failures.get(url) ?? 0) > Date.now()) return
    const pending = new Promise<{ media: string; data: Uint8Array } | undefined>(resolve => {
      this.queue.push(() => {
        this.downloading++
        void this.download(url).then(resolve, () => {
          if (!this.stop.signal.aborted) {
            if (this.failures.size >= 256) this.failures.delete(this.failures.keys().next().value!)
            this.failures.set(url, Date.now() + 10 * 60_000)
          }
          resolve(undefined)
        }).finally(() => {
          this.downloading--
          this.pending.delete(url)
          this.drain()
        })
      })
    })
    this.pending.set(url, pending)
    this.drain()
    return pending
  }

  private drain() {
    while (this.downloading < 4 && this.queue.length) this.queue.shift()!()
  }

  private async download(raw: string) {
    this.stop.signal.throwIfAborted()
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash ||
      !/\.(png|jpe?g|webp)$/i.test(url.pathname)) throw new Error('Invalid icon URL')
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(4_000)])
    // Resolve once, then pin the checked address while retaining TLS verification of the hostname.
    const addresses = await lookup(url.hostname, { family: 4, all: true })
    signal.throwIfAborted()
    if (!addresses.length || addresses.some(item => !publicIPv4(item.address))) throw new Error('Nonpublic icon destination')
    const ip = addresses[0].address
    const { data, declaredType } = await new Promise<{ data: Buffer; declaredType: string }>((resolve, reject) => {
      const req = request(url, { agent: false, family: 4, signal, headers: { accept: 'image/png, image/jpeg, image/webp' },
        lookup: (_host, options, callback) => {
          if (options.all) callback(null, [{ address: ip, family: 4 }])
          else callback(null, ip, 4)
        },
      }, response => {
        if (response.statusCode !== 200) { response.destroy(); reject(new Error('Invalid icon response')); return }
        const declaredType = response.headers['content-type']?.split(';')[0].trim().toLowerCase() ?? ''
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(declaredType)) {
          response.destroy()
          reject(new Error('Unsupported content type'))
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        response.on('error', reject)
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > 512 * 1024) response.destroy(new Error('Icon too large'))
          else chunks.push(chunk)
        })
        response.on('end', () => resolve({ data: Buffer.concat(chunks), declaredType }))
      })
      req.on('error', reject)
      req.end()
    })
    const media = imageType(data)
    if (!media || media !== declaredType) throw new Error('Unsupported icon')
    this.stop.signal.throwIfAborted()
    try { this.catalog.putIcon(raw, media, data) }
    catch { /* Still serve a validated image if SQLite is temporarily busy. */ }
    return { media, data }
  }

  cancel() {
    this.stop.abort()
    this.failures.clear()
  }
}
