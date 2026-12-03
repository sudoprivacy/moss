import { flightFields, type FlightField } from './flightInfo.js'

const patterns: Record<FlightField, RegExp> = {
  location: /(?:飞|航行|飞机|我们现在|我们正|目前在|现在在).{0,9}(?:哪[里儿]|哪了|哪[个座]?(?:城市|个市|个省)|什么地方|什么位置)|飞机.{0,4}位置|下方.{0,5}城市/,
  coordinates: /经纬度|经度|纬度/,
  altitude: /海拔|离地.{0,4}(?:高|多少)|(?:飞行|当前|飞机|现在的?)高度|飞.{0,3}多高/,
  remainingTime: /(?:还有|还要|还需|还得|还要飞|剩余|剩下).{0,7}(?:多久|多长时间|时间|几分钟)|多久.{0,4}(?:能到|到达|落地)/,
  remainingDistance: /(?:还有|剩余|剩下|还要|还需|还得).{0,6}(?:多远|距离|航程|多少公里)|离.{0,6}(?:目的地|终点).{0,5}多远/,
  elapsedTime: /(?:已经?|已|一共|总共).{0,5}(?:多久|多长时间|飞行时间)|飞了.{0,3}(?:多久|多长时间)/,
  elapsedDistance: /(?:已经?|已|累计|一共|总共).{0,5}(?:多远|距离|多少公里)|飞了.{0,3}(?:多远|多少公里)/,
  weather: /天气|外面.{0,4}(?:晴|下雨)/,
  time: /现在.{0,3}几点|今天.{0,3}(?:几号|几月)|(?:当前|航班|现在的?)时间|现在.{0,5}日期/,
}

export function flightRequest(text: string): FlightField[] {
  if (/座位|座椅|阅读灯|氛围灯|桌板|订单|餐食|按摩|航班号/.test(text)) return []
  const clauses = text.split(/[，,。？?！!、；;]/u)
  const fields = flightFields.filter(key => clauses.some(clause => patterns[key].test(clause)))
  if (fields.includes('elapsedTime') && /[，、和？?]\s*(?:又)?(?:有)?多远/.test(text) && !fields.includes('elapsedDistance')) fields.push('elapsedDistance')
  if (fields.includes('remainingTime') && /[，、和？?]\s*(?:有)?多远/.test(text) && !fields.includes('remainingDistance')) fields.push('remainingDistance')
  return fields
}

export function flightFollowup(text: string) {
  return /^(?:那么?|还有)?(?:距离|航程|时间)呢[？?。！!]*$/.test(text.trim())
}

export function resolveFlightFollowup(text: string, prior: unknown): FlightField | undefined {
  if (!Array.isArray(prior)) return
  const remaining = prior.some(field => field === 'remainingTime' || field === 'remainingDistance')
  const elapsed = prior.some(field => field === 'elapsedTime' || field === 'elapsedDistance')
  if (remaining === elapsed) return
  if (/时间/.test(text)) return remaining ? 'remainingTime' : 'elapsedTime'
  return remaining ? 'remainingDistance' : 'elapsedDistance'
}

export function needsFlightInterpretation(text: string) {
  return /(?:这趟|咱们这一路|本次航程|这段航程|这趟飞行|这架飞机).{0,20}(?:进度|到哪|走了多少|走了多久|情况|上空|走了多远|进展)/.test(text)
}
