import { loadFlightGeography, type Point } from './flightGeography.js'
import type { CabinConfig } from './types.js'
import type { CabinStore } from './store.js'

export const flightFields = ['location', 'coordinates', 'altitude', 'remainingTime', 'remainingDistance', 'elapsedTime', 'elapsedDistance', 'weather', 'time'] as const
export type FlightField = typeof flightFields[number]
type Sample = { value: string | number | Point; received: number }
type Snapshot = Partial<Record<Exclude<FlightField, 'location'>, Sample>>
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const numeric = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const labels: Record<FlightField, string> = { location:'飞机的位置', coordinates:'经纬度', altitude:'飞行高度', remainingTime:'预计剩余飞行时间', remainingDistance:'剩余航程', elapsedTime:'已飞行时间', elapsedDistance:'已飞行距离', weather:'天气', time:'时间' }
const weatherLabels: Record<string,string> = { sunny:'晴朗', cloudy:'多云', overcast:'阴天', rainy:'有雨', snowy:'有雪', foggy:'有雾' }
const summaryFields = { remaining_flight_time:'remainingTime', remaining_distance_km:'remainingDistance', elapsed_flight_time:'elapsedTime', cumulative_distance_km:'elapsedDistance', weather:'weather', time:'time' } as const

function validSummary(field: FlightField, value: unknown): value is string | number {
  if (field.endsWith('Distance')) return numeric(value) && value >= 0
  if (typeof value !== 'string') return false
  if (field === 'weather') return value.trim().length > 0 && value.length <= 64
  if (field === 'time') {
    if (!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value)) return false
    const iso = value.replace(' ', 'T') + 'Z'
    const parsed = Date.parse(iso)
    return Number.isFinite(parsed) && new Date(parsed).toISOString().replace('.000','') === iso
  }
  return /^\d{1,4}:[0-5]\d:[0-5]\d$/.test(value)
}

function clockText(value: string) {
  const [year, month, day, hour, minute, second] = value.split(/[- :]/).map(Number)
  return `${year}年${month}月${day}日${hour}时${minute}分${second}秒`
}

function duration(value: string) {
  const [hours, minutes, seconds] = value.split(':').map(Number)
  return `${hours ? hours+'小时' : ''}${minutes ? minutes+'分' : ''}${seconds || (!hours && !minutes) ? seconds+'秒' : ''}`
}

function coords([lon, lat]: Point) {
  return `${lat < 0 ? '南纬' : '北纬'}${Math.abs(lat).toFixed(4)}度，${lon < 0 ? '西经' : '东经'}${Math.abs(lon).toFixed(4)}度`
}

export class FlightInfo {
  private snapshot: Snapshot
  private readonly fresh = new Set<keyof Snapshot>()
  private locate?: (point: Point) => string | undefined
  private place?: string
  private pendingLookup?: ReturnType<typeof setImmediate>
  private timer?: ReturnType<typeof setTimeout>
  private dirty = false
  private stamp?: number
  private sequence?: {prefix: string; number: number}
  readonly metrics = { positions:0, summaries:0, olderPositions:0, invalidFields:0 }

  constructor(private store: CabinStore, private config: CabinConfig, private now = Date.now) {
    const restored = store.readFlightSnapshot()
    this.snapshot = object(restored) ? restored as Snapshot : {}
    if (!config.flightLocationOverride?.trim()) {
      try { this.locate = loadFlightGeography() } catch (error) { console.warn('[flight-info] offline boundaries unavailable', error) }
      this.updatePlace()
    }
  }

  resetConnection() {
    this.fresh.clear()
    this.stamp = undefined
    this.sequence = undefined
  }

  private updatePlace() {
    this.pendingLookup = undefined
    const point = this.snapshot.coordinates?.value
    this.place = Array.isArray(point) ? this.locate?.(point) : undefined
  }

  private save(field: keyof Snapshot, value: Sample['value']) {
    this.snapshot[field] = { value, received:this.now() }
    this.fresh.add(field)
    this.dirty = true
    if (!this.timer) this.scheduleFlush()
  }

  private scheduleFlush() {
    this.timer = setTimeout(() => {
      try { this.flush() } catch (error) {
        console.warn('[flight-info] snapshot write failed', error)
        this.scheduleFlush()
      }
    }, 1000).unref()
  }

  private flush() {
    clearTimeout(this.timer)
    this.timer = undefined
    if (!this.dirty) return
    this.store.saveFlightSnapshot(this.snapshot)
    this.dirty = false
  }

  close() {
    if (this.pendingLookup) clearImmediate(this.pendingLookup)
    try { this.flush() } catch (error) { console.warn('[flight-info] shutdown snapshot write failed', error) }
  }

  ingest(content: unknown) {
    if (!object(content)) return
    if (object(content.payload)) {
      const packet = content.payload
      if (packet.mavpackettype !== 'CE25_INS_POSITION') return
      const stamp = numeric(content.timestamp) ? content.timestamp : undefined
      const sequence = typeof content.seq === 'string' && /^(.*?)(\d+)$/.exec(content.seq)
      const previous = this.sequence
      const olderSeq = sequence && previous && previous.prefix === sequence[1] && Number(sequence[2]) <= previous.number
      if ((stamp !== undefined && this.stamp !== undefined && stamp < this.stamp) || ((stamp === this.stamp || stamp === undefined) && olderSeq)) {
        this.metrics.olderPositions++
        return
      }
      const {lon, lat, alt} = packet
      const validPoint = numeric(lon) && Math.abs(lon) <= 180 && numeric(lat) && Math.abs(lat) <= 90
      if (!validPoint && !numeric(alt)) { this.metrics.invalidFields++; return }
      if (stamp !== undefined) this.stamp = stamp
      if (sequence) this.sequence = {prefix:sequence[1]!, number:Number(sequence[2])}
      if (validPoint) {
        this.save('coordinates', [lon,lat])
        this.place = undefined
        if (this.locate && !this.pendingLookup) this.pendingLookup = setImmediate(() => this.updatePlace())
      }
      if (numeric(alt)) this.save('altitude', alt)
      this.metrics.positions++
      return
    }
    let accepted = false
    for (const [key, field] of Object.entries(summaryFields)) {
      if (!Object.hasOwn(content,key)) continue
      if (validSummary(field,content[key])) { this.save(field,content[key]); accepted = true }
      else this.metrics.invalidFields++
    }
    if (accepted) this.metrics.summaries++
  }

  reply(fields: FlightField[]) {
    return fields.map(field => this.phrase(field)).join('，') + '。'
  }

  private phrase(field: FlightField): string {
    const override = this.config.flightLocationOverride?.trim()
    if (field === 'location' && override) return `现在位于${override}上空`
    const key = field === 'location' ? 'coordinates' : field
    const sample = this.snapshot[key]
    if (!sample) return `暂时还没有收到${labels[field]}信息`
    const age = ['coordinates','altitude'].includes(key) ? this.config.flightPositionMaxAgeMs ?? 15000 : this.config.flightSummaryMaxAgeMs ?? 60000
    const stale = !this.fresh.has(key) || this.now() - sample.received > age
    if (stale && field !== 'location') return `${labels[field]}信息暂时没有更新`
    const value = sample.value
    switch (field) {
      case 'location': return (stale ? '位置信息暂时没有更新，最近一次记录在' : '现在位于') + (this.place ? this.place + (this.place.endsWith('附近') ? '' : '上空') : coords(value as Point))
      case 'coordinates': return coords(value as Point)
      case 'altitude': return `当前飞行高度约${Math.round(Number(value))}米`
      case 'remainingTime': return '预计还有' + duration(String(value))
      case 'elapsedTime': return '已经飞行' + duration(String(value))
      case 'remainingDistance': return `剩余约${Number(Number(value).toFixed(1))}公里`
      case 'elapsedDistance': return `已飞行约${Number(Number(value).toFixed(1))}公里`
      case 'weather': return Object.hasOwn(weatherLabels,String(value).trim().toLowerCase()) ? '天气' + weatherLabels[String(value).trim().toLowerCase()] : '暂时无法确认天气情况'
      case 'time': return '现在是' + clockText(String(value))
    }
  }
}
