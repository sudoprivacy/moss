import http from 'http'
import { createHmac, randomBytes, randomUUID } from 'crypto'
import { readFile, stat } from 'fs/promises'
import path from 'path'
import type { RuntimeService } from '../runtimeService.js'
import type { ServerConfig } from '../types.js'
import { buildConversationKey, issueCabinToken, verifyCabinTokenDetailed } from './auth.js'
import { CabinDemoState } from './demo.js'
import {
  CabinServices,
  buildRouteFromCommand,
  MossSubmittedTurnError,
  normalizeCabinPassengerReply,
  shouldBufferCabinReply,
  isAffirmationReply,
  looksLikeHardwareOffer,
  buildCabinComfortOffer,
  type CabinSeatAudioPlayback,
} from './service.js'
import { CabinHealthReportService } from './healthReports.js'
import { CabinStore } from './store.js'
import { CabinLogger, type CabinLogContext, summarizeContext } from './logger.js'
import type { CabinPassengerContext, CabinToolCall, CabinTokenPayload } from './types.js'
import { isOrderSelection, mentionsOrderTarget } from './orders.js'
import { orderChoice, orderReply } from './orderLanguage.js'
import { comfortAction, comfortActions, comfortOffer as localizedComfortOffer, confirmsOffer } from './comfortLanguage.js'
import { clarifyText, defaultConversationLanguageMode, languageCode, languageScope, wrongReplyLanguage, type Language } from './language.js'
import { deniedCommand, hypotheticalCommand, hardwareReply, invalidSetting, isSpoken, message, readingLightQuestion, lightStatusReply } from './commandLanguage.js'
import { greetingReply, isFixedSpeechReply } from './greeting.js'
import { boundLight, describeLight, lightingTurn } from './seatLighting.js'
import type { FlightInfo } from './flightInfo.js'
import { flightRequest, flightFollowup, resolveFlightFollowup, needsFlightInterpretation } from './flightDialogue.js'

type JsonBody = Record<string, unknown>

type UploadedFile = {
  fieldName: string
  filename: string
  contentType: string
  data: Buffer
}

type MultipartForm = {
  file: UploadedFile
  fields: Record<string, string>
}

type CabinRequestIdentity =
  | { mode: 'seat'; seat: { aircraftNo: string; seatNo: string } }
  | { mode: 'tablet-token'; payload: CabinTokenPayload; tablet: { tabletToken: string; tabletId: string } }

class CabinHttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

function mapServiceError(error: unknown): CabinHttpError {
  const message = error instanceof Error ? error.message : String(error)
  if (/ASR response missing text/i.test(message)) {
    return new CabinHttpError(400, 'ASR_NO_SPEECH', 'No valid speech was detected in the audio')
  }
  if (/ASR request failed|ASR timeout/i.test(message)) {
    return new CabinHttpError(500, 'ASR_FAILED', message)
  }
  if (/LLM request failed|Moss session|runner|socket/i.test(message)) {
    return new CabinHttpError(500, 'AGENT_FAILED', message)
  }
  if (message === 'MISSING_SEAT_CONTEXT') {
    return new CabinHttpError(400, 'MISSING_SEAT_CONTEXT', 'Seat context is required to start a health report')
  }
  if (message === 'HEALTH_REPORT_NOT_FOUND') {
    return new CabinHttpError(404, 'HEALTH_REPORT_NOT_FOUND', 'Health report was not found')
  }
  if (message === 'HEALTH_REPORT_FORBIDDEN') {
    return new CabinHttpError(403, 'HEALTH_REPORT_FORBIDDEN', 'Health report does not belong to this seat')
  }
  return new CabinHttpError(500, 'INTERNAL_ERROR', message)
}

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

type TraceStage = (phase: string, details?: Record<string, unknown>) => void
const requestTrace = new WeakMap<http.ServerResponse, TraceStage>()
const upstreamRequestIdPattern = /^(?:req_[a-f\d]{16}|[a-f\d]{16,32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i
const traceKey = randomBytes(32)
function textReference(conversationId: string, text: string): string {
  return createHmac('sha256', traceKey).update(JSON.stringify([conversationId, text.trim()])).digest('hex').slice(0, 24)
}

function writeSse(res: http.ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\n`)
  res.write(`data: ${JSON.stringify(data)}\n\n`)
  if (event === 'delta') {
    const content = (data as { content?: unknown })?.content
    if (typeof content === 'string' && content.trim()) requestTrace.get(res)?.('sse.first_text')
  } else if (['start', 'done', 'error'].includes(event)) {
    const code = (data as { code?: string })?.code
    requestTrace.get(res)?.(`sse.${event}`, code ? { code } : undefined)
  }
}

function serializeAudioPlayback(playback: CabinSeatAudioPlayback): Record<string, unknown> {
  return {
    status: playback.status,
    ...(playback.requestId ? { request_id: playback.requestId } : {}),
    ...(playback.matchedCount !== undefined ? { matched_count: playback.matchedCount } : {}),
    ...(playback.sentCount !== undefined ? { sent_count: playback.sentCount } : {}),
    ...(playback.audioUrl ? { audio_url: playback.audioUrl } : {}),
    elapsed_ms: playback.elapsedMs,
    ...(playback.error ? { error: playback.error } : {}),
  }
}

function getHeader(req: http.IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()]
  return typeof value === 'string' ? value : undefined
}

function getBearerToken(req: http.IncomingMessage): string | null {
  const header = getHeader(req, 'authorization')
  if (!header) return null
  const match = header.match(/^Bearer\s+(.+)$/i)
  return match?.[1] ?? null
}

function requireTabletHeaders(req: http.IncomingMessage): { tabletToken: string; tabletId: string } {
  const tabletToken = getHeader(req, 'x-cabin-tablet-token')
  const tabletId = getHeader(req, 'x-cabin-tablet-id')
  if (!tabletToken) {
    throw new CabinHttpError(401, 'MISSING_TABLET_TOKEN', 'X-Cabin-Tablet-Token is required')
  }
  if (!tabletId) {
    throw new CabinHttpError(400, 'MISSING_TABLET_ID', 'X-Cabin-Tablet-Id is required')
  }
  return { tabletToken, tabletId }
}

function requireSeatHeaders(req: http.IncomingMessage): { aircraftNo: string; seatNo: string } {
  const aircraftNo = getHeader(req, 'x-cabin-aircraft-no')?.trim()
  const seatNo = getHeader(req, 'x-cabin-seat-no')?.trim()
  if (!aircraftNo) {
    throw new CabinHttpError(400, 'MISSING_AIRCRAFT_NO', 'X-Cabin-Aircraft-No is required')
  }
  if (!seatNo) {
    throw new CabinHttpError(400, 'MISSING_SEAT_NO', 'X-Cabin-Seat-No is required')
  }
  if (aircraftNo.length > 128 || /[\u0000-\u001f\u007f]/.test(aircraftNo)) {
    throw new CabinHttpError(400, 'INVALID_AIRCRAFT_NO', 'X-Cabin-Aircraft-No is invalid')
  }
  if (seatNo.length > 128 || /[\u0000-\u001f\u007f]/.test(seatNo)) {
    throw new CabinHttpError(400, 'INVALID_SEAT_NO', 'X-Cabin-Seat-No is invalid')
  }
  return { aircraftNo, seatNo }
}

function requireCabinToken(req: http.IncomingMessage, config: ServerConfig['cabin']): CabinTokenPayload {
  const token = getBearerToken(req)
  if (!token) {
    throw new CabinHttpError(401, 'MISSING_AUTHORIZATION', 'Authorization bearer token is required')
  }
  const result = verifyCabinTokenDetailed(token, { secret: config.tokenSecret })
  const payload = result.payload
  if (!payload) {
    if (result.reason === 'expired') {
      throw new CabinHttpError(401, 'TOKEN_EXPIRED', 'Cabin token expired')
    }
    throw new CabinHttpError(403, 'INVALID_AUTHORIZATION', 'Invalid cabin token')
  }
  return payload
}

function readRawBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', chunk => {
      const buf = Buffer.from(chunk)
      total += buf.length
      if (total > maxBytes) {
        reject(new CabinHttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large'))
        req.destroy()
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function readJsonBody(req: http.IncomingMessage): Promise<JsonBody> {
  const raw = await readRawBody(req, 1024 * 1024)
  if (!raw.toString('utf8').trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.toString('utf8'))
  } catch {
    throw new CabinHttpError(400, 'INVALID_JSON', 'Invalid JSON body')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CabinHttpError(400, 'INVALID_JSON', 'JSON body must be an object')
  }
  return parsed as JsonBody
}

function parseContentDisposition(value: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const part of value.split(';')) {
    const [rawKey, ...rawRest] = part.trim().split('=')
    const key = rawKey?.trim().toLowerCase()
    if (!key || rawRest.length === 0) continue
    result[key] = rawRest.join('=').trim().replace(/^"|"$/g, '')
  }
  return result
}

async function readMultipartForm(req: http.IncomingMessage): Promise<MultipartForm> {
  const contentType = getHeader(req, 'content-type') || ''
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i)
  const boundary = boundaryMatch?.[1] || boundaryMatch?.[2]
  if (!boundary) {
    throw new CabinHttpError(400, 'INVALID_MULTIPART', 'multipart boundary is required')
  }

  const body = await readRawBody(req, 25 * 1024 * 1024)
  const delimiter = Buffer.from(`--${boundary}`)
  const fields: Record<string, string> = {}
  let file: UploadedFile | null = null
  let offset = 0
  while (offset < body.length) {
    const start = body.indexOf(delimiter, offset)
    if (start < 0) break
    const next = body.indexOf(delimiter, start + delimiter.length)
    if (next < 0) break
    let part = body.subarray(start + delimiter.length, next)
    if (part.subarray(0, 2).toString() === '\r\n') part = part.subarray(2)
    if (part.subarray(part.length - 2).toString() === '\r\n') part = part.subarray(0, part.length - 2)
    const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'))
    if (headerEnd > 0) {
      const headerText = part.subarray(0, headerEnd).toString('utf8')
      const data = part.subarray(headerEnd + 4)
      const headers = new Map<string, string>()
      for (const line of headerText.split('\r\n')) {
        const colon = line.indexOf(':')
        if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim())
      }
      const disposition = headers.get('content-disposition')
      if (disposition) {
        const params = parseContentDisposition(disposition)
        if ((params.name === 'audio' || params.name === 'file') && params.filename) {
          file = {
            fieldName: params.name,
            filename: params.filename,
            contentType: headers.get('content-type') || 'application/octet-stream',
            data,
          }
        } else if (params.name && !params.filename) {
          fields[params.name] = data.toString('utf8').trim()
        }
      }
    }
    offset = next
  }

  if (!file) throw new CabinHttpError(400, 'MISSING_AUDIO', 'multipart field "audio" is required')
  if (file.data.length > 10 * 1024 * 1024) {
    throw new CabinHttpError(400, 'AUDIO_TOO_LARGE', 'audio file exceeds 10 MB')
  }
  const isWav = /\.wav$/i.test(file.filename) || /audio\/(wav|x-wav|wave)/i.test(file.contentType)
  if (!isWav) {
    throw new CabinHttpError(400, 'INVALID_AUDIO_FORMAT', 'audio must be a wav file')
  }
  return { file, fields }
}

function stringField(body: JsonBody, key: string): string | undefined {
  const value = body[key]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function stringBodyField(body: JsonBody, key: string): string | undefined {
  const value = body[key]
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

function requiredBodyField(body: JsonBody, key: string): string {
  const value = stringBodyField(body, key)
  if (!value) {
    throw new CabinHttpError(400, 'INVALID_REQUEST', `${key} is required`)
  }
  return value
}

function optionalCabinTokenFields(body: JsonBody): Omit<CabinTokenPayload, 'tabletToken' | 'tabletId' | 'issuedAt' | 'expiresAt'> {
  return {
    seatNo: requiredBodyField(body, 'seatNo'),
    columnNo: requiredBodyField(body, 'columnNo'),
    flightSeatId: requiredBodyField(body, 'flightSeatId'),
    aircraftSeatId: stringBodyField(body, 'aircraftSeatId'),
    aircraftId: stringBodyField(body, 'aircraftId'),
    aircraftNo: stringBodyField(body, 'aircraftNo'),
    tabletType: stringBodyField(body, 'tabletType'),
    bindingId: stringBodyField(body, 'bindingId'),
    contextStatus: stringBodyField(body, 'contextStatus'),
    passengerGender: stringBodyField(body, 'passengerGender'),
    passengerTitle: stringBodyField(body, 'passengerTitle'),
  }
}

function validateLanguage(value: string | undefined, multilingual = false): string {
  const language = value || 'auto'
  if (multilingual && language !== 'auto') {
    const code = languageCode(language)
    if (code) return code
    throw new CabinHttpError(400, 'INVALID_LANGUAGE', 'Unsupported language')
  }
  if (!['auto', 'zh', 'en', 'fr', 'ja', 'ko'].includes(language)) {
    throw new CabinHttpError(400, 'INVALID_LANGUAGE', 'language must be one of auto/zh/en/fr/ja/ko')
  }
  return language
}

function normalizeLanguage(value: string | undefined): string {
  if (!value || value === 'auto') return 'unknown'
  const normalized = value.toLowerCase()
  if (normalized.startsWith('zh')) return 'zh'
  if (normalized.startsWith('en')) return 'en'
  if (normalized.startsWith('fr')) return 'fr'
  if (normalized.startsWith('ja')) return 'ja'
  if (normalized.startsWith('ko')) return 'ko'
  return 'unknown'
}

function parseMessageSource(value: string | undefined): 'voice' | 'text' {
  if (!value) return 'text'
  if (value === 'voice' || value === 'text') return value
  throw new CabinHttpError(400, 'INVALID_REQUEST', 'source must be voice or text')
}

function formatCabinTime(ms: number): string {
  const date = new Date(ms + 8 * 60 * 60 * 1000)
  return `${date.toISOString().slice(0, 19)}+08:00`
}

function todayFlightDate(): string {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

function objectField(value: unknown, key: string): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const child = (value as Record<string, unknown>)[key]
  return child && typeof child === 'object' && !Array.isArray(child)
    ? child as Record<string, unknown>
    : null
}

function stringFromObject(value: unknown, ...keys: string[]): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const obj = value as Record<string, unknown>
  for (const key of keys) {
    const raw = obj[key]
    if (typeof raw === 'string' && raw.trim()) return raw.trim()
    if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
  }
  return undefined
}

async function fetchPassengerContext(
  config: ServerConfig['cabin'],
  tablet: { tabletToken: string; tabletId: string },
  logger?: CabinLogger,
  logContext?: CabinLogContext,
): Promise<CabinPassengerContext> {
  if (!config.passengerInfoUrl) {
    throw new CabinHttpError(500, 'PASSENGER_INFO_NOT_CONFIGURED', 'cabin.passengerInfoUrl is required')
  }
  let response: Response | null = null
  let lastError: unknown
  const start = Date.now()
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 10_000)
    try {
      response = await fetch(config.passengerInfoUrl, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          'tablet-token': tablet.tabletToken,
          'x-cabin-tablet-token': tablet.tabletToken,
          ...(config.passengerInfoAuth ? { authorization: config.passengerInfoAuth } : {}),
        },
        body: JSON.stringify({
          privacyLevel: config.passengerInfoPrivacyLevel,
        }),
      })
      break
    } catch (error) {
      lastError = error
      if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 300))
    } finally {
      clearTimeout(timeout)
    }
  }
  if (!response) {
    const message = lastError instanceof Error ? lastError.message : String(lastError)
    logger?.log({
      type: 'outbound',
      ...summarizeContext({ ...logContext, tabletId: tablet.tabletId }),
      upstream: 'passenger-info',
      method: 'POST',
      url: config.passengerInfoUrl,
      ok: false,
      elapsedMs: Date.now() - start,
      errorMessage: message,
    })
    throw new CabinHttpError(502, 'PASSENGER_INFO_FAILED', `Passenger info request failed: ${message}`)
  }
  if (!response.ok) {
    logger?.log({
      type: 'outbound',
      ...summarizeContext({ ...logContext, tabletId: tablet.tabletId }),
      upstream: 'passenger-info',
      method: 'POST',
      url: config.passengerInfoUrl,
      status: response.status,
      ok: false,
      elapsedMs: Date.now() - start,
    })
    throw new CabinHttpError(502, 'PASSENGER_INFO_FAILED', `Passenger info request failed: ${response.status}`)
  }
  const envelope = await response.json() as unknown
  if (envelope && typeof envelope === 'object' && !Array.isArray(envelope)) {
    const code = (envelope as Record<string, unknown>).code
    const msg = (envelope as Record<string, unknown>).msg
    if (code !== undefined && code !== 0 && code !== '0') {
      const message = typeof msg === 'string' && msg.trim()
        ? msg.trim()
        : 'Invalid tablet token'
      logger?.log({
        type: 'outbound',
        ...summarizeContext({ ...logContext, tabletId: tablet.tabletId }),
        upstream: 'passenger-info',
        method: 'POST',
        url: config.passengerInfoUrl,
        status: response.status,
        ok: false,
        elapsedMs: Date.now() - start,
        errorCode: 'INVALID_TABLET_TOKEN',
        errorMessage: message,
      })
      throw new CabinHttpError(401, 'INVALID_TABLET_TOKEN', message)
    }
  }
  const data = objectField(envelope, 'data') || (envelope && typeof envelope === 'object' ? envelope as Record<string, unknown> : null)
  if (!data) {
    throw new CabinHttpError(502, 'PASSENGER_INFO_INVALID', 'Passenger info response missing data')
  }
  const flight = objectField(data, 'flight')
  const passenger = objectField(data, 'passenger')
  const flightId = stringFromObject(data, 'flightId', 'flight_id') || stringFromObject(flight, 'flightId', 'flight_id')
  const flightDate = stringFromObject(data, 'flightDate', 'flight_date') || stringFromObject(flight, 'flightDate', 'flight_date')
  const seatId = stringFromObject(data, 'seatNo', 'seat_id', 'seatId') || stringFromObject(passenger, 'seatNo', 'seat_id', 'seatId')
  if (!flightId) throw new CabinHttpError(502, 'PASSENGER_INFO_INVALID', 'Passenger info response missing flightId')
  if (!flightDate) throw new CabinHttpError(502, 'PASSENGER_INFO_INVALID', 'Passenger info response missing flightDate')
  const context = {
    passengerId: stringFromObject(passenger, 'passengerId', 'id'),
    passengerRef: stringFromObject(passenger, 'passengerRef', 'passenger_ref') || stringFromObject(data, 'passengerRef', 'passenger_ref'),
    passengerName: stringFromObject(passenger, 'displayName', 'passengerName', 'passengerNameMasked')
      || stringFromObject(data, 'displayName', 'passengerName', 'passengerNameMasked'),
    passengerGender: stringFromObject(passenger, 'gender', 'sex', 'passengerGender', 'passengerSex')
      || stringFromObject(data, 'gender', 'sex', 'passengerGender', 'passengerSex'),
    passengerTitle: stringFromObject(passenger, 'title', 'salutation', 'passengerTitle')
      || stringFromObject(data, 'title', 'salutation', 'passengerTitle'),
    flightId,
    flightDate,
    flightNo: stringFromObject(flight, 'flightNo', 'flight_no') || stringFromObject(data, 'flightNo', 'flight_no'),
    flightSeatId: stringFromObject(data, 'flightSeatId', 'flight_seat_id'),
    seatId,
    tabletId: tablet.tabletId,
    tabletAccessToken: stringFromObject(data, 'tabletAccessToken', 'tablet_access_token'),
    language: stringFromObject(passenger, 'language') || stringFromObject(data, 'language'),
  }
  logger?.log({
    type: 'outbound',
    ...summarizeContext({
      ...logContext,
      tabletId: context.tabletId,
      seatNo: context.seatId,
      flightId: context.flightId,
    }),
    upstream: 'passenger-info',
    method: 'POST',
    url: config.passengerInfoUrl,
    status: response.status,
    ok: true,
    elapsedMs: Date.now() - start,
  })
  return context
}

async function fetchSeatContext(
  config: ServerConfig['cabin'],
  seat: { aircraftNo: string; seatNo: string },
  logger?: CabinLogger,
  logContext?: CabinLogContext,
): Promise<CabinPassengerContext> {
  if (!config.passengerInfoUrl) {
    throw new CabinHttpError(500, 'SEAT_CONTEXT_NOT_CONFIGURED', 'cabin.passengerInfoUrl is required')
  }
  let url: URL
  try {
    url = new URL(config.passengerInfoUrl)
  } catch {
    throw new CabinHttpError(500, 'SEAT_CONTEXT_NOT_CONFIGURED', 'cabin.passengerInfoUrl is invalid')
  }
  let response: Response | null = null
  let lastError: unknown
  const start = Date.now()
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 10_000)
    try {
      response = await fetch(url, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          ...(config.passengerInfoAuth ? { authorization: config.passengerInfoAuth } : {}),
        },
        body: JSON.stringify({
          aircraftNo: seat.aircraftNo,
          seatNo: seat.seatNo,
        }),
      })
      break
    } catch (error) {
      lastError = error
      if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 300))
    } finally {
      clearTimeout(timeout)
    }
  }

  const logUrl = `${url.origin}${url.pathname}`
  if (!response) {
    const message = lastError instanceof Error ? lastError.message : String(lastError)
    logger?.log({
      type: 'outbound',
      ...summarizeContext({ ...logContext, seatNo: seat.seatNo }),
      upstream: 'seat-context',
      method: 'POST',
      url: logUrl,
      ok: false,
      elapsedMs: Date.now() - start,
      errorCode: 'SEAT_CONTEXT_FAILED',
      errorMessage: message,
      details: { aircraft_no: seat.aircraftNo, seat_no: seat.seatNo },
    })
    throw new CabinHttpError(502, 'SEAT_CONTEXT_FAILED', `Seat context request failed: ${message}`)
  }
  if (!response.ok) {
    logger?.log({
      type: 'outbound',
      ...summarizeContext({ ...logContext, seatNo: seat.seatNo }),
      upstream: 'seat-context',
      method: 'POST',
      url: logUrl,
      status: response.status,
      ok: false,
      elapsedMs: Date.now() - start,
      errorCode: 'SEAT_CONTEXT_FAILED',
      details: { aircraft_no: seat.aircraftNo, seat_no: seat.seatNo },
    })
    throw new CabinHttpError(502, 'SEAT_CONTEXT_FAILED', `Seat context request failed: ${response.status}`)
  }

  const failInvalidResponse = (code: 'SEAT_CONTEXT_FAILED' | 'SEAT_CONTEXT_INVALID', message: string): never => {
    logger?.log({
      type: 'outbound',
      ...summarizeContext({ ...logContext, seatNo: seat.seatNo }),
      upstream: 'seat-context',
      method: 'POST',
      url: logUrl,
      status: response.status,
      ok: false,
      elapsedMs: Date.now() - start,
      errorCode: code,
      errorMessage: message,
      details: { aircraft_no: seat.aircraftNo, seat_no: seat.seatNo },
    })
    throw new CabinHttpError(502, code, message)
  }

  let envelope: unknown
  try {
    envelope = await response.json()
  } catch {
    return failInvalidResponse('SEAT_CONTEXT_INVALID', 'Seat context response is not valid JSON')
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return failInvalidResponse('SEAT_CONTEXT_INVALID', 'Seat context response must be an object')
  }
  const code = (envelope as Record<string, unknown>).code
  if (code !== 0 && code !== '0') {
    const msg = (envelope as Record<string, unknown>).msg
    const message = typeof msg === 'string' && msg.trim() ? msg.trim() : 'Seat context request was rejected'
    return failInvalidResponse('SEAT_CONTEXT_FAILED', message)
  }
  const data = objectField(envelope, 'data')
  if (!data) {
    return failInvalidResponse('SEAT_CONTEXT_INVALID', 'Seat context response missing data')
  }
  const flight = objectField(data, 'flight')
  const passenger = objectField(data, 'passenger')
  const flightId = stringFromObject(data, 'flightId', 'flight_id') || stringFromObject(flight, 'flightId', 'flight_id')
  const flightDate = stringFromObject(data, 'flightDate', 'flight_date') || stringFromObject(flight, 'flightDate', 'flight_date')
  const passengerRef = stringFromObject(passenger, 'passengerRef', 'passenger_ref')
    || stringFromObject(data, 'passengerRef', 'passenger_ref')
  if (!flightId) return failInvalidResponse('SEAT_CONTEXT_INVALID', 'Seat context response missing flightId')
  if (!flightDate) return failInvalidResponse('SEAT_CONTEXT_INVALID', 'Seat context response missing flightDate')
  if (!passengerRef) return failInvalidResponse('SEAT_CONTEXT_INVALID', 'Seat context response missing passengerRef')

  const context: CabinPassengerContext = {
    contextMode: 'seat',
    passengerId: stringFromObject(passenger, 'passengerId', 'id'),
    passengerRef,
    passengerName: stringFromObject(passenger, 'displayName', 'passengerName', 'passengerNameMasked')
      || stringFromObject(data, 'displayName', 'passengerName', 'passengerNameMasked'),
    passengerGender: stringFromObject(passenger, 'gender', 'sex', 'passengerGender', 'passengerSex')
      || stringFromObject(data, 'gender', 'sex', 'passengerGender', 'passengerSex'),
    passengerTitle: stringFromObject(passenger, 'title', 'salutation', 'passengerTitle')
      || stringFromObject(data, 'title', 'salutation', 'passengerTitle'),
    flightId,
    flightDate,
    flightNo: stringFromObject(flight, 'flightNo', 'flight_no') || stringFromObject(data, 'flightNo', 'flight_no'),
    flightSeatId: stringFromObject(data, 'flightSeatId', 'flight_seat_id'),
    seatId: seat.seatNo,
    columnNo: stringFromObject(data, 'columnNo', 'column_no'),
    aircraftSeatId: stringFromObject(data, 'aircraftSeatId', 'aircraft_seat_id'),
    aircraftId: stringFromObject(data, 'aircraftId', 'aircraft_id'),
    aircraftNo: seat.aircraftNo,
    tabletId: stringFromObject(data, 'tabletId', 'tablet_id') || `seat:${seat.aircraftNo}:${seat.seatNo}`,
    tabletAccessToken: stringFromObject(data, 'tabletAccessToken', 'tablet_access_token'),
    tabletType: stringFromObject(data, 'tabletType', 'tablet_type'),
    bindingId: stringFromObject(data, 'bindingId', 'binding_id'),
    language: stringFromObject(passenger, 'language') || stringFromObject(data, 'language'),
  }
  logger?.log({
    type: 'outbound',
    ...summarizeContext({
      ...logContext,
      tabletId: context.tabletId,
      seatNo: context.seatId,
      flightId: context.flightId,
    }),
    upstream: 'seat-context',
    method: 'POST',
    url: logUrl,
    status: response.status,
    ok: true,
    elapsedMs: Date.now() - start,
    details: { aircraft_no: seat.aircraftNo, seat_no: seat.seatNo },
  })
  return context
}

async function contextFromToken(
  config: ServerConfig['cabin'],
  payload: CabinTokenPayload,
  headers: { tabletToken: string; tabletId: string },
  logger?: CabinLogger,
  logContext?: CabinLogContext,
): Promise<CabinPassengerContext> {
  if (payload.tabletId !== headers.tabletId || payload.tabletToken !== headers.tabletToken) {
    throw new CabinHttpError(401, 'UNAUTHORIZED', 'Cabin token does not match tablet headers')
  }
  const passengerContext = await fetchPassengerContext(config, headers, logger, logContext)
  return {
    ...passengerContext,
    tabletToken: payload.tabletToken,
    tabletId: payload.tabletId,
    seatId: passengerContext.seatId || payload.seatNo,
    flightSeatId: passengerContext.flightSeatId || payload.flightSeatId,
    columnNo: payload.columnNo,
    aircraftSeatId: payload.aircraftSeatId,
    aircraftId: payload.aircraftId,
    aircraftNo: payload.aircraftNo,
    tabletType: payload.tabletType,
    bindingId: payload.bindingId,
    contextStatus: payload.contextStatus,
    passengerGender: passengerContext.passengerGender || payload.passengerGender,
    passengerTitle: passengerContext.passengerTitle || payload.passengerTitle,
  }
}

export function createCabinApi(options: {
  flightInfo?: FlightInfo
  config: ServerConfig
  runtime: RuntimeService
  healthReports?: CabinHealthReportService
}): {
  prepareShortDialogue: CabinServices['prepareShortDialogue']
  handle: (req: http.IncomingMessage, res: http.ServerResponse, pathname: string) => Promise<boolean>
} {
  const cabinConfig = options.config.cabin
  const languageMode = cabinConfig.conversationLanguageMode ?? defaultConversationLanguageMode
  const store = new CabinStore(options.runtime.store.db)
  const cabinLogger = new CabinLogger(options.config)
  const healthReports = options.healthReports ?? new CabinHealthReportService({
    config: cabinConfig,
    store,
    logger: cabinLogger,
  })
  const services = new CabinServices({
    config: cabinConfig,
    store,
    runtime: options.runtime,
    logger: cabinLogger,
    createMossSession: async (context) => {
      if (!cabinConfig.createMossSession || cabinConfig.dialogueMode !== 'agent') return `cabin-${randomUUID()}`
      const orgId = options.runtime.authService.listAllOrganizations().organizations[0]?.id
      if (!orgId) throw new Error('No organization available for cabin moss session')
      const created = await options.runtime.createSession({
        cwd: options.config.workspace,
        dangerouslySkipPermissions: true,
        userId: 'cabin-system',
        orgId,
        role: 'user',
        scopes: ['sessions:create'],
        assistantName: cabinConfig.assistantName,
        assistantDisplayName: cabinConfig.assistantDisplayName,
        source: 'cabin',
        channelChatId: context.contextMode === 'seat'
          ? `cabin:${buildConversationKey(context)}`
          : `${context.flightId}:${context.passengerId || context.passengerRef || context.tabletId}`,
        runtime: {
          type: options.config.defaultRuntime,
          engine: 'scode',
          hostMode: 'user',
          model: cabinConfig.llmModel,
        },
      })
      return created.sessionId
    },
  })
  const demoState = new CabinDemoState(options.config, services, cabinLogger)

  function registerManagedSeatFromToken(
    body: JsonBody,
    tablet: { tabletToken: string; tabletId: string },
    tokenContext: Omit<CabinTokenPayload, 'tabletToken' | 'tabletId' | 'issuedAt' | 'expiresAt'>,
    requestId: string,
  ): void {
    try {
      const seat = store.upsertManagedSeat({
        aircraftNo: tokenContext.aircraftNo,
        flightId: stringBodyField(body, 'flightId') || stringBodyField(body, 'flight_id') || 'AUTO',
        flightDate: stringBodyField(body, 'flightDate') || stringBodyField(body, 'flight_date') || todayFlightDate(),
        seatNo: tokenContext.seatNo,
        columnNo: tokenContext.columnNo,
        flightSeatId: tokenContext.flightSeatId,
        aircraftSeatId: tokenContext.aircraftSeatId,
        tabletId: tablet.tabletId,
        tabletType: tokenContext.tabletType,
      })
      cabinLogger.log({
        type: 'outbound',
        requestId,
        tabletId: tablet.tabletId,
        upstream: 'cabin-managed-seat',
        method: 'UPSERT',
        ok: true,
        elapsedMs: 0,
        details: {
          source: 'auth-token',
          flight_id: seat.flightId,
          flight_date: seat.flightDate,
          seat_no: seat.seatNo,
          flight_seat_id: seat.flightSeatId,
        },
      })
    } catch (error) {
      cabinLogger.log({
        type: 'outbound',
        requestId,
        tabletId: tablet.tabletId,
        upstream: 'cabin-managed-seat',
        method: 'UPSERT',
        ok: false,
        elapsedMs: 0,
        errorMessage: error instanceof Error ? error.message : String(error),
        details: {
          source: 'auth-token',
          seat_no: tokenContext.seatNo,
          flight_seat_id: tokenContext.flightSeatId,
        },
      })
      throw new CabinHttpError(500, 'MANAGED_SEAT_REGISTER_FAILED', 'Failed to register cabin managed seat')
    }
  }

  function requireCabinRequestIdentity(req: http.IncomingMessage): CabinRequestIdentity {
    if ((cabinConfig.contextMode ?? 'tablet-token') === 'seat') {
      return { mode: 'seat', seat: requireSeatHeaders(req) }
    }
    return {
      mode: 'tablet-token',
      payload: requireCabinToken(req, cabinConfig),
      tablet: requireTabletHeaders(req),
    }
  }

  async function resolveCabinContext(identity: CabinRequestIdentity, requestId: string): Promise<CabinPassengerContext> {
    if (identity.mode === 'seat') {
      const context = await fetchSeatContext(cabinConfig, identity.seat, cabinLogger, {
        requestId,
        seatNo: identity.seat.seatNo,
      })
      try {
        store.upsertManagedSeatFromContext(context)
      } catch (error) {
        cabinLogger.log({
          type: 'outbound',
          requestId,
          tabletId: context.tabletId,
          seatNo: context.seatId,
          flightId: context.flightId,
          upstream: 'cabin-managed-seat',
          method: 'UPSERT',
          ok: false,
          elapsedMs: 0,
          errorMessage: error instanceof Error ? error.message : String(error),
          details: { source: 'seat-context' },
        })
        throw new CabinHttpError(
          500,
          'MANAGED_SEAT_REGISTER_FAILED',
          'Failed to register cabin managed seat',
        )
      }
      return context
    }
    return contextFromToken(cabinConfig, identity.payload, identity.tablet, cabinLogger, {
      requestId,
      tabletId: identity.tablet.tabletId,
    })
  }

  async function handleAuthToken(req: http.IncomingMessage, res: http.ServerResponse, requestId: string): Promise<void> {
    if ((cabinConfig.contextMode ?? 'tablet-token') === 'seat') {
      throw new CabinHttpError(404, 'AUTH_TOKEN_DISABLED', 'Cabin access tokens are disabled in seat context mode')
    }
    const tablet = requireTabletHeaders(req)
    const body = await readJsonBody(req)
    const tokenContext = optionalCabinTokenFields(body)
    registerManagedSeatFromToken(body, tablet, tokenContext, requestId)
    const token = issueCabinToken({
      ...tablet,
      ...tokenContext,
    }, {
      secret: cabinConfig.tokenSecret,
      ttlSeconds: cabinConfig.tokenTtlSeconds,
    })
    writeJson(res, 200, {
      status: 'ok',
      access_token: token,
      token_type: 'Bearer',
      expires_in: cabinConfig.tokenTtlSeconds,
    })
    cabinLogger.log({
      type: 'outbound',
      requestId,
      tabletId: tablet.tabletId,
      upstream: 'cabin-token',
      method: 'SIGN',
      ok: true,
      elapsedMs: 0,
      details: {
        expires_in: cabinConfig.tokenTtlSeconds,
        seat_no: tokenContext.seatNo,
        flight_seat_id: tokenContext.flightSeatId,
      },
    })
  }

  async function prepareDialogue(identity: CabinRequestIdentity, res: http.ServerResponse, requestId: string) {
    const trace = requestTrace.get(res)
    trace?.('input.ready')
    const context = await resolveCabinContext(identity, requestId)
    trace?.('context.ready')
    const conversation = await services.ensureConversation(context)
    trace?.('conversation.ready')
    return { context, conversation }
  }

  async function handleVoiceQuery(req: http.IncomingMessage, res: http.ServerResponse, requestId: string): Promise<void> {
    const identity = requireCabinRequestIdentity(req)
    const form = await readMultipartForm(req)
    const file = form.file
    const language = validateLanguage(form.fields.language, languageMode !== 'legacy')
    const { context, conversation } = await prepareDialogue(identity, res, requestId)
    const scope = languageMode !== 'legacy' ? languageScope(`${conversation.id}:${store.languageEpoch(conversation.id)}`, context) : undefined
    const logContext = {
      requestId,
      tabletId: context.tabletId,
      seatNo: context.seatId,
      flightId: context.flightId,
      conversationId: conversation.id,
    }
    let result: Awaited<ReturnType<CabinServices['transcribe']>>
    try {
      result = await services.transcribe({
        audio: file.data,
        filename: file.filename,
        contentType: file.contentType,
        language: language === 'auto' ? undefined : language,
        detectLanguage: !!scope,
        logContext,
      })
    } catch (error) {
      throw mapServiceError(error)
    }
    const message = store.appendMessage({
      conversationId: conversation.id,
      role: 'user',
      source: 'voice',
      content: result.text,
    })
    store.insertVoiceLog({
      conversationId: conversation.id,
      messageId: message.id,
      type: 'asr',
      text: result.text,
      status: 'ok',
      elapsedMs: result.elapsedMs,
    })
    if (scope) store.recordLanguage(scope, result.text, result.language, language !== 'auto')
    requestTrace.get(res)?.('asr.ready', { text_ref: textReference(conversation.id, result.text) })
    writeJson(res, 200, {
      status: 'ok',
      seat_id: context.seatId || '',
      language: languageMode === 'enabled' ? result.language : normalizeLanguage(language === 'auto' ? context.language : language),
      text: result.text,
    })
  }

  async function streamChatReply(input: {
    res: http.ServerResponse
    context: CabinPassengerContext
    conversation: Awaited<ReturnType<CabinServices['ensureConversation']>>
    text: string
    source: 'voice' | 'text'
    requestId: string
    clientId?: string
  }): Promise<void> {
    const { res, context, conversation, text, source, requestId } = input
    requestTrace.get(res)?.('chat.ready', { text_ref: textReference(conversation.id, text) })
    const language = context.replyLanguage
    const spoken = language && isSpoken(language) ? language : undefined
    const comfortEpoch = store.languageEpoch(conversation.id)
    const scope = language ? languageScope(`${conversation.id}:${comfortEpoch}`, context) : undefined
    const lightScope = scope ?? languageScope(`${conversation.id}:${comfortEpoch}`, context)
    if (input.clientId && !store.claimClientTurn(lightScope, input.clientId)) {
      const reply = spoken === 'en' ? 'This request has already been received.' : '已收到这次请求。'
      writeSse(res, 'delta', { content: reply })
      writeSse(res, 'done', { intent: 'duplicate', slots: {}, reply_text: reply })
      res.end()
      return
    }
    const pendingComfort = scope ? store.getComfortOffer(scope) : undefined
    const pendingOrderCancellation = store.getPendingOrderCancellation(conversation.id)
    const allowPendingSelection = !scope || store.takeOrderChoices(scope, pendingOrderCancellation?.candidates ?? [])
    const logContext = {
      requestId,
      tabletId: context.tabletId,
      seatNo: context.seatId,
      flightId: context.flightId,
      conversationId: conversation.id,
    }
    const userMessage = store.appendMessage({
      conversationId: conversation.id,
      role: 'user',
      source,
      content: text,
    })
    const completeReply = async (input: {
      reply: string
      intent?: string | null
      slots?: Record<string, unknown> | null
      toolCalls?: CabinToolCall[] | null
      emitDelta?: boolean
      routed?: string
      cacheableAudio?: boolean
      ok?: boolean
    }): Promise<void> => {
      if (scope && pendingComfort && input.routed !== 'comfort-clarify') store.consumeComfortOffer(scope, pendingComfort)
      const assistantMessage = store.appendMessage({
        conversationId: conversation.id,
        role: 'assistant',
        source: 'agent',
        content: input.reply,
        intent: input.intent,
        slots: input.slots,
        toolCalls: input.toolCalls,
      })
      if (input.emitDelta !== false) writeSse(res, 'delta', { content: input.reply })
      const audioPlayback: CabinSeatAudioPlayback = await services.speakToSeat({
        context,
        text: input.reply,
        title: 'AI 对话',
        logContext,
        cacheable: input.cacheableAudio ?? isFixedSpeechReply(input.routed),
      })
      if (audioPlayback.status !== 'skipped') {
        store.insertVoiceLog({
          conversationId: conversation.id,
          type: 'tts',
          text: input.reply,
          status: audioPlayback.status === 'sent' ? 'ok' : 'error',
          errorMessage: audioPlayback.error,
          elapsedMs: audioPlayback.elapsedMs,
        })
      }
      cabinLogger.log({
        type: 'outbound',
        ...logContext,
        upstream: 'agent-reply',
        method: 'GENERATE',
        ok: input.ok ?? true,
        elapsedMs: 0,
        details: {
          source,
          input_chars: text.length,
          reply_chars: input.reply.length,
          intent: assistantMessage.intent || '',
          routed: input.routed,
          reply_language: language,
          execution_status: input.slots?.execution_status,
          audio_playback: audioPlayback,
        },
      })
      writeSse(res, 'done', {
        intent: assistantMessage.intent || '',
        slots: assistantMessage.slots || {},
        reply_text: input.reply,
        audio_playback: serializeAudioPlayback(audioPlayback),
      })
      res.end()
    }
    const textOnly = Boolean(language && !spoken)
    const lastLight = store.takeLightingTurn(lightScope)
    if (options.flightInfo && (!language || spoken === 'zh')) {
      const fields = flightRequest(text)
      if (flightFollowup(text)) {
        const prior = store.listMessages(conversation.id, 2).find(message => message.role === 'assistant')
        const next = prior?.slots?.flightScope === lightScope && resolveFlightFollowup(text, prior.slots.fields)
        if (next) fields.push(next)
        else return completeReply({reply: /时间/.test(text) ? '您想问剩余飞行时间，还是已经飞行的时间？' : '您想问剩余航程，还是已经飞过的距离？'})
      }
      if (fields.length) return completeReply({reply:options.flightInfo.reply(fields), intent:'flight_info', slots:{fields, flightScope:lightScope}, routed:'flight-info'})
      if (cabinConfig.dialogueMode === 'assistant-short' && needsFlightInterpretation(text)) {
        const result = await services.generateCompactReply({context, messages:[], text, logContext, flightInfo:options.flightInfo})
        return completeReply({...result, slots:{...result.slots, flightScope:lightScope}, routed:'flight-info-tool'})
      }
    }
    const lighting = (!language || spoken === 'zh') && lightingTurn(text, context.seatId, lastLight?.pending, !!lastLight)
    if (lighting) {
      const current = () => store.languageEpoch(conversation.id) === comfortEpoch && store.isLatestPassengerMessage(conversation.id,userMessage.id)
      const clarify = (reply: string) => completeReply({reply,routed:'lighting-clarify'})
      if (lighting.kind === 'reply') return clarify(lighting.reply)
      const skill = lighting.kind === 'mode' ? 'cabin-mode-switch' : lighting.kind === 'status' ? 'cabin-hardware-status-query' : 'cabin-hardware-control'
      if (!await services.allowsCabinSkill(skill) || !boundLight(context.seatId,cabinConfig.managedSeats)) return clarify('当前座位暂时无法使用这项服务。')
      if (!current()) return clarify('这次请求已更新，请再说一次。')
      if (lighting.kind === 'status' || lighting.kind === 'mode') {
        const result = lighting.kind === 'mode' ? await services.executeModeSwitch({context,spec:{cabinMode:lighting.mode},logContext})
          : await services.executeHardwareStatusQuery({context,spec:{targetType:'cabin',statusKey:'ceiling_state'},logContext})
        const reply = lighting.kind === 'status' && result.ok ? describeLight(result.slots.status_data as Record<string,number>,text) : result.reply
        if (lighting.kind === 'status' && current()) store.rememberLightingTurn(lightScope)
        writeSse(res,'tool_call',result.toolCall)
        return completeReply({...result,reply,toolCalls:[result.toolCall],routed:'lighting-'+lighting.kind})
      }
      const prepared = lighting.kind === 'settings' ? await services.prepareLightSettings(context, lighting.settings, logContext) : undefined
      if (!current()) return clarify('这次请求已更新，请再说一次。')
      if (prepared?.pending) {
        store.rememberLightingTurn(lightScope,prepared.pending)
        return clarify(prepared.reply)
      }
      const route = lighting.kind === 'switch' ? buildRouteFromCommand(context,'cabin.ceiling.light',{on:lighting.on})
        : lighting.kind === 'scene' ? buildRouteFromCommand(context,'cabin.scene',{preset:lighting.preset}) : prepared?.route
      if (!route) return clarify('请再具体说明您的灯光需求。')
      const result = await services.executeHardwareControl({route,logContext,reportTransportFailure:true})
      if (current() && result.slots.execution_status === 'dispatched') store.rememberLightingTurn(lightScope)
      writeSse(res,'tool_call',result.toolCall)
      return completeReply({...result,toolCalls:[result.toolCall],routed:'lighting-control'})
    }
    const greeting = cabinConfig.greetingFastPathEnabled !== false && greetingReply(text, language)
    if (greeting) {
      const reply = !language || language === 'zh' ? normalizeCabinPassengerReply({ userText: text, reply: greeting, context }) : greeting
      await completeReply({ reply, routed: 'greeting' })
      return
    }
    if (spoken && invalidSetting(text)) {
      await completeReply({ reply: message(spoken, 'clarify'), routed: 'invalid-device-setting' })
      return
    }
    if (spoken && (deniedCommand(text) || hypotheticalCommand(text))) {
      await completeReply({ reply: message(spoken, 'noAction'), routed: 'hardware-no-action' })
      return
    }
    if (spoken && readingLightQuestion(text)) {
      const result = await services.executeHardwareStatusQuery({ context, spec: { targetType: 'seat', statusKey: 'reading_light' }, logContext })
      writeSse(res, 'tool_call', result.toolCall)
      await completeReply({ ...result, reply: lightStatusReply(spoken, result.slots), toolCalls: [result.toolCall], routed: 'hardware-status' })
      return
    }
    const selection = scope && pendingOrderCancellation && allowPendingSelection ? orderChoice(text,pendingOrderCancellation.candidates) : undefined
    const comfortFollowup = pendingComfort && !selection && !mentionsOrderTarget(text)
    const orderIntent = textOnly || selection || comfortFollowup ? null : await services.resolveOrderIntent({ context, text, logContext })
    if (!textOnly && (orderIntent || (allowPendingSelection && pendingOrderCancellation && isOrderSelection(selection ?? text)))) {
      const orderResult = await services.executeOrderIntent({
        context,
        conversationId: conversation.id,
        text: selection ?? text,
        intent: orderIntent,
        allowPendingSelection,
        logContext,
      })
      const reply = spoken && spoken !== 'zh' ? orderReply(spoken, orderResult)
        : orderResult.slots.reason === 'creation_disabled' ? orderResult.reply
        : normalizeCabinPassengerReply({ userText: text, reply: orderResult.reply, context })
      if (scope && orderResult.slots.execution_status === 'confirmation_required') {
        store.rememberOrderChoices(scope, orderResult.slots.candidates as NonNullable<typeof pendingOrderCancellation>['candidates'])
      }
      if (orderResult.toolCall) writeSse(res, 'tool_call', orderResult.toolCall)
      await completeReply({
        reply,
        intent: orderResult.intent,
        slots: orderResult.slots,
        toolCalls: orderResult.toolCall ? [orderResult.toolCall] : null,
        routed: 'service-order',
        ok: orderResult.ok || orderResult.slots.execution_status === 'confirmation_required',
      })
      return
    }
    const nextComfort = scope && spoken ? comfortAction(text) : undefined
    if (scope && spoken && nextComfort) {
      if (cabinConfig.dialogueMode === 'assistant-short' && !await services.shortRulesAllowComfort()) {
        await completeReply({ reply: message(spoken, 'clarify'), routed: 'no-pending-action' })
        return
      }
      store.recordComfortOffer(scope, nextComfort)
      await completeReply({ reply: localizedComfortOffer(spoken, nextComfort), routed: 'comfort-offer' })
      return
    }
    let confirmed: string | undefined
    let hardwareRoute = textOnly ? null : services.routeHardwareControl({ context, text })
    if (scope && spoken && pendingComfort && !hardwareRoute) {
      const scopedText = `${comfortActions[pendingComfort.action]}。${text}`
      const decision = deniedCommand(scopedText) || hypotheticalCommand(scopedText) ? 'decline'
        : confirmsOffer(text) ? 'confirm' : await services.interpretComfortReply({ action: pendingComfort.action, text, logContext })
      // Recheck after model latency. Atomic consumption prevents concurrent
      // confirmations, resets, expired offers or a replacement offer being replayed.
      const current = store.languageEpoch(conversation.id) === comfortEpoch && store.getComfortOffer(scope)
      if (!current || current.id !== pendingComfort.id) {
        await completeReply({ reply: message(spoken, 'clarify'), routed: 'no-pending-action' })
        return
      }
      if (decision === 'confirm') {
        if (cabinConfig.dialogueMode === 'assistant-short' && !await services.shortRulesAllowComfort()) {
          await completeReply({ reply: message(spoken, 'noAction'), routed: 'no-pending-action' })
          return
        }
        if (!store.consumeComfortOffer(scope, pendingComfort)) {
          await completeReply({ reply: message(spoken, 'clarify'), routed: 'no-pending-action' })
          return
        }
        confirmed = comfortActions[pendingComfort.action]
        hardwareRoute = services.routeHardwareControl({ context, text: confirmed })
        if (!hardwareRoute) {
          await completeReply({ reply: message(spoken, 'clarify'), routed: 'no-pending-action' })
          return
        }
      } else if (decision === 'decline' || decision === 'modify') {
        await completeReply({ reply: message(spoken, decision === 'decline' ? 'noAction' : 'clarify'), routed: 'comfort-declined' })
        return
      } else if (decision === 'unclear') {
        await completeReply({ reply: `${message(spoken, 'clarify')} ${localizedComfortOffer(spoken, pendingComfort.action)}`,
          routed: 'comfort-clarify' })
        return
      } else {
        store.consumeComfortOffer(scope, pendingComfort)
      }
    }
    if (hardwareRoute) {
      if (scope && pendingComfort) store.consumeComfortOffer(scope, pendingComfort)
      writeSse(res, 'tool_call', hardwareRoute.toolCall)
      const result = await services.executeHardwareControl({
        route: hardwareRoute,
        reportTransportFailure: !!language,
        logContext,
      })
      let reply = result.reply
      if (spoken && spoken !== 'zh') {
        reply = hardwareReply(spoken, result.slots)
      } else if (!spoken || result.slots.execution_status === 'dispatched') {
        reply = normalizeCabinPassengerReply({ userText: text, reply, context, hardwareDispatched: result.slots.execution_status === 'dispatched' })
      }
      await completeReply({
        reply,
        intent: result.intent,
        slots: result.slots,
        toolCalls: [result.toolCall],
        routed: confirmed ? 'hardware-confirm' : 'hardware-control',
      })
      return
    }

    // Passenger confirmed a hardware suggestion offered on the previous turn (e.g. we asked
    // "需要我为您把座椅放倒到休息角度吗？" and they replied "好"). Re-route the prior agent
    // offer through the deterministic Path A router and execute the resolved action. This sits
    // between Path A and Path B and only fires for a bare affirmation following an offer, so no
    // existing input path changes behavior.
    if (!language && isAffirmationReply(text)) {
      const lastAssistant = [...store.listMessages(conversation.id, 6)]
        .reverse()
        .find(message => message.role === 'assistant')
      if (lastAssistant && looksLikeHardwareOffer(lastAssistant.content)) {
        const confirmedRoute = services.routeHardwareControl({ context, text: lastAssistant.content })
        if (confirmedRoute) {
          writeSse(res, 'tool_call', confirmedRoute.toolCall)
          const result = await services.executeHardwareControl({ route: confirmedRoute, logContext })
          const reply = normalizeCabinPassengerReply({ userText: lastAssistant.content, reply: result.reply, context, hardwareDispatched: result.slots.execution_status === 'dispatched' })
          await completeReply({
            reply,
            intent: result.intent,
            slots: result.slots,
            toolCalls: [result.toolCall],
            routed: 'hardware-confirm',
          })
          return
        }
      }
    }

    if (scope && spoken) {
      if (confirmsOffer(text)) {
        await completeReply({ reply: message(spoken,'clarify'), routed:'no-pending-action' })
        return
      }
    }
    const comfortOffer = !language && buildCabinComfortOffer({ context, text })
    if (comfortOffer) {
      await completeReply({ reply: comfortOffer, routed: 'comfort-offer' })
      return
    }

    const useCompact = cabinConfig.dialogueMode !== 'agent'
    const useMoss = !useCompact && cabinConfig.createMossSession && !textOnly
    const inferredTool = useCompact || useMoss || language
      ? null
      : services.inferToolCall({ context, text })

    if (inferredTool) {
      writeSse(res, 'tool_call', inferredTool.toolCall)
    }
    let reply: string
    // Path B may resolve a hardware command server-side; the tool_call/intent/slots are
    // only known after the LLM selects a command, so they are surfaced post-hoc.
    let mossToolCall: CabinToolCall | undefined
    let mossIntent: string | undefined
    let mossSlots: Record<string, unknown> | undefined
    const shouldBufferReply = Boolean(language) || shouldBufferCabinReply(text)
    const writeDelta = (delta: string): void => {
      if (shouldBufferReply) return
      writeSse(res, 'delta', { content: delta })
    }
    try {
      if (useCompact) {
        const result = await services.generateCompactReply({
          context, messages: store.listMessages(conversation.id, 30), text, logContext, toolsEnabled: !textOnly,
          allowOffer: Boolean(scope && spoken),
        })
        if (result.offer && scope && spoken) {
          if (store.languageEpoch(conversation.id) !== comfortEpoch || !store.isLatestPassengerMessage(conversation.id, userMessage.id)) {
            await completeReply({ reply: message(spoken, 'clarify'), routed: 'no-pending-action' })
            return
          }
          store.recordComfortOffer(scope, result.offer)
          await completeReply({ reply: result.reply, routed: 'comfort-offer' })
          return
        }
        reply = result.reply
        mossToolCall = result.toolCall
        mossIntent = result.intent
        mossSlots = result.slots
        if (mossToolCall) writeSse(res, 'tool_call', mossToolCall)
      } else if (useMoss) {
        const mossResult = await services.generateReplyWithMossSession({
          mossSessionId: conversation.mossSessionId,
          conversationId: conversation.id,
          currentUserMessageId: userMessage.id,
          context,
          text,
          onDelta: writeDelta,
          logContext,
        })
        reply = mossResult.reply
        mossToolCall = mossResult.toolCall
        mossIntent = mossResult.intent
        mossSlots = mossResult.slots
        if (mossToolCall) {
          writeSse(res, 'tool_call', mossToolCall)
        }
      } else {
        reply = await services.generateReply({
          context,
          messages: store.listMessages(conversation.id, 30),
          text,
          logContext,
        })
      }
    } catch (error) {
      const mapped = mapServiceError(error)
      writeSse(res, 'error', {
        code: mapped.code,
        message: mapped.message,
        retriable: !(error instanceof MossSubmittedTurnError) && mapped.statusCode >= 500,
      })
      res.end()
      return
    }
    if ((!useCompact || !mossToolCall) && (!language || (language === 'zh' && !mossToolCall))) {
      reply = normalizeCabinPassengerReply({ userText: text, reply, context,
        hardwareDispatched: mossSlots?.execution_status === 'dispatched' && typeof mossSlots.command === 'string' })
    }
    if (language && wrongReplyLanguage(reply, language) && (!mossToolCall || mossIntent === 'hardware_status_query')) reply = clarifyText[language]
    // Deltas are streamed live only for free-chat moss turns. Control turns (mossToolCall)
    // and buffered turns emit the full reply once, after the tool_call.
    const streamedIncrementally = useMoss && !shouldBufferReply && !mossToolCall
    await completeReply({
      reply,
      intent: inferredTool?.intent ?? mossIntent,
      slots: inferredTool?.slots ?? mossSlots,
      toolCalls: inferredTool ? [inferredTool.toolCall] : mossToolCall ? [mossToolCall] : null,
      emitDelta: !streamedIncrementally,
      routed: mossToolCall ? 'hardware-control' : undefined,
      cacheableAudio: false,
    })
  }

  async function handleChatSend(req: http.IncomingMessage, res: http.ServerResponse, requestId: string): Promise<void> {
    const identity = requireCabinRequestIdentity(req)
    const body = await readJsonBody(req)
    const text = stringField(body, 'content') || stringField(body, 'text')
    if (!text) throw new CabinHttpError(400, 'MISSING_CONTENT', 'content is required')
    const source = parseMessageSource(stringField(body, 'source'))
    const clientLanguage = stringField(body, 'language')
    const hint = validateLanguage(languageMode !== 'legacy' && clientLanguage === 'unknown' ? 'auto' : clientLanguage, languageMode !== 'legacy')

    const { context, conversation } = await prepareDialogue(identity, res, requestId)
    let replyLanguage: Language | undefined
    if (languageMode !== 'legacy') {
      const scope = languageScope(`${conversation.id}:${store.languageEpoch(conversation.id)}`, context)
      const selected = store.resolveLanguage(scope, text, hint, context.language)
      if (languageMode === 'enabled') replyLanguage = selected
      else cabinLogger.log({ type: 'outbound', requestId, upstream: 'conversation-language-shadow', method: 'RESOLVE', ok: true, elapsedMs: 0, details: { selected } })
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    writeSse(res, 'start', { status: 'ok' })
    await streamChatReply({
      res,
      context: replyLanguage ? { ...context, replyLanguage } : context,
      clientId: getHeader(req, 'idempotency-key'),
      conversation,
      text,
      source,
      requestId,
    })
  }

  async function handleVoiceChatSend(req: http.IncomingMessage, res: http.ServerResponse, requestId: string): Promise<void> {
    const identity = requireCabinRequestIdentity(req)
    const form = await readMultipartForm(req)
    const file = form.file
    const language = validateLanguage(form.fields.language)
    const source = form.fields.source
      ? parseMessageSource(form.fields.source)
      : 'voice'
    const { context, conversation } = await prepareDialogue(identity, res, requestId)
    const logContext = {
      requestId,
      tabletId: context.tabletId,
      seatNo: context.seatId,
      flightId: context.flightId,
      conversationId: conversation.id,
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    writeSse(res, 'start', { status: 'ok' })

    let result: Awaited<ReturnType<CabinServices['transcribe']>>
    try {
      result = await services.transcribe({
        audio: file.data,
        filename: file.filename,
        contentType: file.contentType,
        language: language === 'auto' ? undefined : language,
        logContext,
      })
    } catch (error) {
      const mapped = mapServiceError(error)
      store.insertVoiceLog({
        conversationId: conversation.id,
        type: 'asr',
        status: 'error',
        errorMessage: mapped.message,
      })
      writeSse(res, 'error', {
        code: mapped.code,
        message: mapped.message,
        retriable: mapped.statusCode >= 500,
      })
      res.end()
      return
    }

    store.insertVoiceLog({
      conversationId: conversation.id,
      type: 'asr',
      text: result.text,
      status: 'ok',
      elapsedMs: result.elapsedMs,
    })
    writeSse(res, 'asr_result', {
      status: 'ok',
      seat_id: context.seatId || '',
      language: normalizeLanguage(language === 'auto' ? context.language : language),
      text: result.text,
    })

    await streamChatReply({
      res,
      context,
      conversation,
      text: result.text,
      source,
      requestId,
      clientId: getHeader(req, 'idempotency-key'),
    })
  }

  async function handleHistory(req: http.IncomingMessage, res: http.ServerResponse, url: URL, requestId: string): Promise<void> {
    const identity = requireCabinRequestIdentity(req)
    const context = await resolveCabinContext(identity, requestId)
    const conversation = await services.ensureConversation(context)
    const limit = Number.parseInt(url.searchParams.get('limit') || '20', 10)
    const normalizedLimit = Math.max(1, Math.min(Number.isFinite(limit) ? limit : 20, 100))
    const messages = store.listMessages(conversation.id, normalizedLimit, {
      beforeId: url.searchParams.get('before_id') || undefined,
      afterId: url.searchParams.get('after_id') || undefined,
    })
    writeJson(res, 200, {
      status: 'ok',
      mode: 'CABIN_AI_CHAT',
      messages: messages
        .filter(message => message.role !== 'system')
        .map(message => ({
          id: message.id,
          role: message.role,
          content: message.content,
          source: message.source,
          ...(message.intent ? { intent: message.intent } : {}),
          ...(message.slots ? { slots: message.slots } : {}),
          ...(message.toolCalls ? { tool_calls: message.toolCalls } : {}),
          create_time: formatCabinTime(message.createdAt),
        })),
      next_cursor: messages.length >= normalizedLimit
        ? messages[0]?.id || null
        : null,
    })
  }

  async function handleReset(req: http.IncomingMessage, res: http.ServerResponse, requestId: string): Promise<void> {
    const identity = requireCabinRequestIdentity(req)
    const context = await resolveCabinContext(identity, requestId)
    const conversation = await services.ensureConversation(context)
    store.resetConversation(conversation.id)
    writeJson(res, 200, { status: 'ok', cleared: true })
  }

  async function handleSpeech(req: http.IncomingMessage, res: http.ServerResponse, requestId: string): Promise<void> {
    const identity = requireCabinRequestIdentity(req)
    const body = await readJsonBody(req)
    const text = stringField(body, 'text') || stringField(body, 'content')
    if (!text) throw new CabinHttpError(400, 'MISSING_TEXT', 'text is required')
    const context = await resolveCabinContext(identity, requestId)
    const conversation = await services.ensureConversation(context)
    const logContext = {
      requestId,
      tabletId: context.tabletId,
      seatNo: context.seatId,
      flightId: context.flightId,
      conversationId: conversation.id,
    }
    const result = await services.speech(text, logContext)
    store.insertVoiceLog({
      conversationId: conversation.id,
      type: 'tts',
      text,
      status: 'ok',
      elapsedMs: result.elapsedMs,
    })
    res.writeHead(200, {
      'content-type': result.contentType,
      'content-length': result.audio.length,
    })
    res.end(result.audio)
  }

  async function handleHealthReportStart(req: http.IncomingMessage, res: http.ServerResponse, requestId: string): Promise<void> {
    if (!cabinConfig.healthReportEnabled) {
      throw new CabinHttpError(404, 'HEALTH_REPORT_DISABLED', 'Health report API is disabled')
    }
    const identity = requireCabinRequestIdentity(req)
    const body = await readJsonBody(req)
    const context = await resolveCabinContext(identity, requestId)
    try {
      const result = healthReports.startReport(context, {
        requestId,
        language: stringBodyField(body, 'language'),
      })
      writeJson(res, 200, result)
    } catch (error) {
      throw mapServiceError(error)
    }
  }

  async function handleHealthReportGet(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    reportId: string,
    requestId: string,
  ): Promise<void> {
    if (!cabinConfig.healthReportEnabled) {
      throw new CabinHttpError(404, 'HEALTH_REPORT_DISABLED', 'Health report API is disabled')
    }
    const identity = requireCabinRequestIdentity(req)
    const context = await resolveCabinContext(identity, requestId)
    try {
      const result = healthReports.getReport(reportId, context)
      writeJson(res, 200, result)
    } catch (error) {
      throw mapServiceError(error)
    }
  }

  async function handleDemoFlightState(req: http.IncomingMessage, res: http.ServerResponse, requestId: string): Promise<void> {
    if (!cabinConfig.flightStateDemoEnabled) {
      throw new CabinHttpError(404, 'NOT_FOUND', 'Cabin flight state demo is disabled')
    }
    const body = await readJsonBody(req)
    try {
      const result = await demoState.handleFlightState(body, { requestId })
      writeJson(res, 200, result)
    } catch (error) {
      throw mapServiceError(error)
    }
  }

  function handleDemoAlerts(res: http.ServerResponse): void {
    if (!cabinConfig.flightStateDemoEnabled) {
      throw new CabinHttpError(404, 'NOT_FOUND', 'Cabin flight state demo is disabled')
    }
    writeJson(res, 200, {
      status: 'ok',
      alerts: demoState.alerts,
    })
  }

  function handleDemoBroadcasts(res: http.ServerResponse): void {
    if (!cabinConfig.flightStateDemoEnabled) {
      throw new CabinHttpError(404, 'NOT_FOUND', 'Cabin flight state demo is disabled')
    }
    writeJson(res, 200, {
      status: 'ok',
      broadcasts: demoState.broadcasts,
    })
  }

  async function handleBroadcastAsset(res: http.ServerResponse, filename: string): Promise<void> {
    if (!/^[A-Za-z0-9_.-]+$/.test(filename)) {
      throw new CabinHttpError(400, 'INVALID_BROADCAST_FILE', 'Invalid broadcast filename')
    }
    const filePath = path.join(options.config.rootDir, 'cabin-broadcasts', filename)
    let fileStat: Awaited<ReturnType<typeof stat>>
    try {
      fileStat = await stat(filePath)
    } catch {
      throw new CabinHttpError(404, 'BROADCAST_NOT_FOUND', 'Cabin broadcast asset not found')
    }
    if (!fileStat.isFile()) {
      throw new CabinHttpError(404, 'BROADCAST_NOT_FOUND', 'Cabin broadcast asset not found')
    }
    const data = await readFile(filePath)
    const contentType = filename.endsWith('.wav')
      ? 'audio/wav'
      : filename.endsWith('.mp3')
        ? 'audio/mpeg'
        : 'text/plain; charset=utf-8'
    res.writeHead(200, {
      'content-type': contentType,
      'content-length': data.length,
      'cache-control': 'public, max-age=3600',
    })
    res.end(data)
  }

  return {
    prepareShortDialogue: () => services.prepareShortDialogue(),
    async handle(req, res, pathname) {
      if (!cabinConfig.enabled || !pathname.startsWith('/v1/')) return false
      const requestId = cabinLogger.createRequestId()
      const startedAt = Date.now()
      res.setHeader('x-request-id', requestId)
      const inboundBase = {
        requestId,
        method: req.method || '',
        path: pathname,
      }
      let streamFailed = false
      if (req.method === 'POST' && ['/v1/voice/query', '/v1/voice-chat/send', '/v1/ai-chat/send'].includes(pathname)) {
        const start = performance.now()
        const seen = new Set<string>()
        const trace: TraceStage = (phase, details) => {
          if (seen.has(phase)) return
          seen.add(phase)
          if (phase === 'sse.error') streamFailed = true
          cabinLogger.log({ ...inboundBase, type: 'stage', ok: !streamFailed, elapsedMs: Math.round(performance.now() - start), details: { phase, ...details } })
        }
        requestTrace.set(res, trace)
        res.once('close', () => {
          if (!res.writableFinished) trace('connection.closed')
        })
      }
      const logInbound = (event: {
        status: number
        ok: boolean
        errorCode?: string
        errorMessage?: string
        details?: Record<string, unknown>
      }): void => {
        cabinLogger.log({
          type: 'inbound',
          ...inboundBase,
          status: event.status,
          ok: event.ok && !streamFailed,
          elapsedMs: Date.now() - startedAt,
          errorCode: event.errorCode,
          errorMessage: event.errorMessage,
          details: event.details,
        })
      }
      const handleInbound = async (handler: () => void | Promise<void>, route = pathname): Promise<true> => {
        inboundBase.path = route
        const upstreamId = req.headers['x-request-id']
        const length = req.headers['content-length']
        cabinLogger.log({
          ...inboundBase, type: 'inbound_start', elapsedMs: 0,
          details: {
            phase: 'request.accepted',
            upstream_request_id: typeof upstreamId === 'string' && upstreamRequestIdPattern.test(upstreamId) ? upstreamId : undefined,
            content_length: length !== undefined && /^\d{1,15}$/.test(length) ? Number(length) : undefined,
          },
        })
        await handler()
        logInbound({ status: res.statusCode, ok: res.statusCode < 400 })
        return true
      }
      try {
        const url = new URL(req.url || '/', 'http://localhost')
        const isHead = req.method === 'HEAD'
        if (req.method === 'POST' && pathname === '/v1/auth/token') {
          return await handleInbound(() => handleAuthToken(req, res, requestId))
        }
        if (req.method === 'POST' && pathname === '/v1/voice/query') {
          return await handleInbound(() => handleVoiceQuery(req, res, requestId))
        }
        if (req.method === 'POST' && pathname === '/v1/voice-chat/send') {
          return await handleInbound(() => handleVoiceChatSend(req, res, requestId))
        }
        if (req.method === 'POST' && pathname === '/v1/ai-chat/send') {
          return await handleInbound(() => handleChatSend(req, res, requestId))
        }
        if (req.method === 'GET' && pathname === '/v1/ai-chat/history') {
          return await handleInbound(() => handleHistory(req, res, url, requestId))
        }
        if (req.method === 'POST' && pathname === '/v1/ai-chat/reset') {
          return await handleInbound(() => handleReset(req, res, requestId))
        }
        if (req.method === 'POST' && pathname === '/v1/tts/speech') {
          return await handleInbound(() => handleSpeech(req, res, requestId))
        }
        if (req.method === 'POST' && pathname === '/v1/health-reports/start') {
          return await handleInbound(() => handleHealthReportStart(req, res, requestId))
        }
        const healthReportMatch = pathname.match(/^\/v1\/health-reports\/([^/]+)$/)
        if (req.method === 'GET' && healthReportMatch) {
          return await handleInbound(() => handleHealthReportGet(req, res, decodeURIComponent(healthReportMatch[1] || ''), requestId), '/v1/health-reports/:id')
        }
        if (req.method === 'POST' && pathname === '/v1/cabin-demo/flight-state') {
          return await handleInbound(() => handleDemoFlightState(req, res, requestId))
        }
        if (req.method === 'GET' && pathname === '/v1/cabin-demo/alerts') {
          return await handleInbound(() => handleDemoAlerts(res))
        }
        if (req.method === 'GET' && pathname === '/v1/cabin-demo/broadcasts') {
          return await handleInbound(() => handleDemoBroadcasts(res))
        }
        const broadcastMatch = pathname.match(/^\/v1\/cabin\/broadcasts\/([^/]+)$/)
        if ((req.method === 'GET' || isHead) && broadcastMatch) {
          return await handleInbound(() => handleBroadcastAsset(res, decodeURIComponent(broadcastMatch[1] || '')), '/v1/cabin/broadcasts/:filename')
        }
        return false
      } catch (error) {
        if (res.headersSent) {
          try {
            writeSse(res, 'error', {
              code: 'INTERNAL_ERROR',
              message: error instanceof Error ? error.message : String(error),
            })
          } catch {
            // ignore secondary write failures
          }
          res.end()
          logInbound({
            status: 500,
            ok: false,
            errorCode: 'INTERNAL_ERROR',
            errorMessage: error instanceof Error ? error.message : String(error),
          })
          return true
        }
        if (error instanceof CabinHttpError) {
          writeJson(res, error.statusCode, {
            status: 'error',
            code: error.code,
            message: error.message,
          })
          logInbound({
            status: error.statusCode,
            ok: false,
            errorCode: error.code,
            errorMessage: error.message,
          })
          return true
        }
        const mapped = mapServiceError(error)
        writeJson(res, mapped.statusCode, {
          status: 'error',
          code: mapped.code,
          message: mapped.message,
        })
        logInbound({
          status: mapped.statusCode,
          ok: false,
          errorCode: mapped.code,
          errorMessage: mapped.message,
        })
        return true
      }
    },
  }
}
