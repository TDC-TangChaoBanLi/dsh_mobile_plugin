/**
 * QR rendering. The vendored encoder is MIT licensed (see vendor/). The Host
 * returns a self-contained SVG data URI so the browser never loads a QR
 * library or third-party script.
 */
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const qrcode = require('../vendor/qrcode.cjs')

const cache = new Map()
const CACHE_LIMIT = 32

export function makeQr(text, options = {}) {
  const value = String(text)
  if (!value) throw new Error('QR content is empty')
  const cellSize = options.cellSize ?? 4
  const margin = options.margin ?? 2
  const key = `${cellSize}:${margin}:${value}`
  const cached = cache.get(key)
  if (cached) return cached
  const qr = qrcode(0, 'M')
  qr.addData(value, 'Byte')
  qr.make()
  const svg = qr.createSvgTag(cellSize, margin, 'DSH Mobile access link')
  const normalized = svg.includes('xmlns=')
    ? svg
    : svg.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"')
  const result = {
    svg: normalized,
    dataUri: `data:image/svg+xml;base64,${Buffer.from(normalized, 'utf8').toString('base64')}`,
    moduleCount: qr.getModuleCount(),
  }
  cache.set(key, result)
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    cache.delete(oldest)
  }
  return result
}

export function clearQrCache() {
  cache.clear()
}
