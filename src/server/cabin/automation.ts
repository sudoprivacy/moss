import { appendFile, mkdir, writeFile, access, rename, stat } from 'fs/promises'
import { dirname, join } from 'path'
import { createHash, randomUUID } from 'crypto'
import WebSocket from 'ws'

import type { ServerConfig } from '../types.js'
import { CabinStore } from './store.js'
import type { FlightInfo } from './flightInfo.js'
import { lightState } from './seatLighting.js'
import type { CabinManagedSeat } from './types.js'
import type { CabinHealthReportService } from './healthReports.js'
import { CabinBroadcastClient } from './broadcastClient.js'
import { fetchWithTimeout } from './http.js'
import { assertTtsBackend, isQwenTts, ttsGenerationOptions } from './ttsOptions.js'
import { speechText } from './speechText.js'
import { audioSha256, wavMetadata } from './audioFingerprint.js'
import { withDeadline } from './deadline.js'

type FlightDataMessage = {
  mavpackettype?: string
  afcs_status_data?: unknown[]
  control_mode?: number
  current_leg_index?: number
  id?: number
  Time?: string
}

type PhaseName =
  | 'taxi_in'
  | 'taxiing'
  | 'takeoff_prepare'
  | 'takeoff'
  | 'climb'
  | 'cruise'
  | 'descent'
  | 'landing_approach'
  | 'landing_complete'
  | 'go_around'
  | 'unknown'

type HardwareStatusKey = 'posture' | 'tray' | 'safety' | 'reading_light' | 'ceiling_state' | 'bag' | 'glass_state'

type HardwareStatus = {
  aircraftNo?: string
  target: string
  key: string
  data: Record<string, unknown>
  lastUpdateTime?: number
}

type AutomationLogEvent = {
  event: string
  requestId?: string
  aircraftNo?: string | null
  flightId?: string
  flightDate?: string | null
  phaseCode?: number | null
  phaseName?: string
  seatNo?: string | null
  method?: string
  url?: string
  status?: number
  ok?: boolean
  elapsedMs?: number
  error?: string
  details?: Record<string, unknown>
}

type SeatProblem = {
  type: string
  severity: 'warning' | 'critical'
  message: string
  details?: Record<string, unknown>
}

type AutomationControl = {
  command: 'seat.cushion' | 'seat.tray.close' | 'seat.light' | 'cabin.ceiling.light'
  params: Record<string, string>
}

type DelayedSeatControl = AutomationControl & {
  command: 'seat.cushion' | 'seat.tray.close'
}

type BroadcastAsset = {
  file: string
  url: string
  text: string
  title: string
  cacheKey: string
  cacheHit: boolean
}

const PHASE_LABELS: Record<number, string> = {
  1: '滑入',
  2: '起飞前准备',
  3: '起飞滑跑',
  4: '起飞抬轮',
  5: '初始爬升',
  6: '爬升',
  7: '巡航',
  8: '下降',
  9: '初始进近',
  10: '最终进近',
  11: '拉平',
  12: '跑道对准',
  13: '低机头',
  14: '着陆滑跑',
  15: '着陆滑跑结束',
  16: '划出',
  17: '复飞',
}

const BROADCAST_SPECS: Partial<Record<PhaseName, { title: string; zh: string; en: string }>> = {
  taxiing: {
    title: '滑行阶段广播',
    zh: '女士们，先生们：飞机已经开始滑行。为了您的安全，请您尽快在座位上坐好，系紧安全带。同时，请您收起小桌板，调正座椅靠背，将调光窗保持在全开状态。在“系好安全带”信号灯熄灭前，请勿离开座位。谢谢您的配合。',
    en: 'Ladies and gentlemen, the aircraft is now taxiing. For your safety, please be seated and fasten your seat belt. Please ensure your tray table is closed, your seat back is in the full upright position, and your window shade is fully open. Please remain seated until the seat belt sign is turned off. Thank you for your cooperation.',
  },
  climb: {
    title: '爬升阶段广播',
    zh: '女士们，先生们：飞机正处于爬升阶段。在此期间可能伴有颠簸，请您在座位上坐好并全程系紧安全带。现在您可以调低座椅靠背或使用小桌板。当飞机达到巡航高度后，我们将为您提供客舱服务。谢谢。',
    en: 'Ladies and gentlemen, we are currently climbing to our cruise altitude. As we may encounter turbulence, please remain seated with your seat belt securely fastened. You may now adjust your seat back and use your tray table. Our cabin service will begin shortly once we reach our cruising altitude. Thank you.',
  },
  descent: {
    title: '下降阶段广播',
    zh: '女士们，先生们：飞机已经开始下降，预计稍后着陆。请您回到座位坐好，系紧安全带。为了确保洗手间锁扣状态安全，即刻起客舱洗手间将停止使用，请您配合。谢谢。',
    en: 'Ladies and gentlemen, the aircraft has started its descent and we expect to land shortly. Please return to your seat and fasten your seat belt securely. For safety reasons, the lavatories are now closed for the remainder of the flight. Thank you for your cooperation.',
  },
  landing_approach: {
    title: '降落进近阶段广播',
    zh: '女士们，先生们：飞机已进入最终进近阶段，即将着陆。请您再次确认安全带已扣好并系紧。现在请您收起小桌板和脚踏板，调正座椅靠背，并将调光窗保持在全开状态。为了安全起见，所有的电子设备请调至飞行模式或关闭。谢谢。',
    en: 'Ladies and gentlemen, we are on our final approach for landing. Please ensure that your seat belt is securely fastened. At this time, please stow your tray table, return your seat back to the full upright position, and open your window shade. All electronic devices must be set to flight mode or turned off for landing. Thank you.',
  },
}

const MAX_AUTOMATION_LOG_BYTES = 50 * 1024 * 1024
const SEAT_CONTROL_VERIFY_DELAY_MS = 20_000

export class CabinFlightAutomation {
  private ws: WebSocket | null = null
  private stopped = false
  private reconnectTimer: NodeJS.Timeout | null = null
  private connectTimeoutTimer: NodeJS.Timeout | null = null
  private heartbeatTimer: NodeJS.Timeout | null = null
  private reconnectAttempts = 0
  private lastActivityAt = 0
  private lastPhaseCode: number | null = null
  private phaseGeneration = 0
  private readonly logFile: string
  private readonly broadcastClient: CabinBroadcastClient
  private readonly ttsInflight = new Map<string, Promise<BroadcastAsset>>()
  private readonly pendingSeatControlVerifications = new Map<string, NodeJS.Timeout>()
  private phaseTaskQueue: Promise<void> = Promise.resolve()
  private readonly emittedAlertKeys = new Set<string>()

  constructor(
    private readonly config: ServerConfig,
    private readonly store: CabinStore,
    private readonly healthReports?: CabinHealthReportService,
    private readonly seatControlVerifyDelayMs = SEAT_CONTROL_VERIFY_DELAY_MS,
    private readonly flightInfo?: FlightInfo,
  ) {
    this.logFile = config.cabin.automationLogFile || join(config.rootDir, 'logs', 'cabin-automation.jsonl')
    this.broadcastClient = new CabinBroadcastClient(config.cabin)
  }

  start(): void {
    if ((!this.config.cabin.automationEnabled && !this.flightInfo) || !this.config.cabin.flightStateWsUrl) {
      this.log({ event: 'automation.disabled', ok: true })
      return
    }
    if (this.config.cabin.automationEnabled) this.seedConfiguredSeats()
    this.connect()
  }

  stop(): void {
    this.stopped = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.clearWsTimers()
    for (const timer of this.pendingSeatControlVerifications.values()) clearTimeout(timer)
    this.pendingSeatControlVerifications.clear()
    this.ws?.close()
    this.ws = null
    this.flightInfo?.close()
  }

  private connect(): void {
    if (this.stopped || !this.config.cabin.flightStateWsUrl) return
    const url = this.config.cabin.flightStateWsUrl
    this.log({ event: 'ws.connect', url, ok: true })
    const ws = new WebSocket(url)
    this.ws = ws
    this.lastActivityAt = Date.now()
    this.startConnectTimeout(ws, url)

    ws.on('open', () => {
      this.flightInfo?.resetConnection()
      this.clearConnectTimeout()
      this.reconnectAttempts = 0
      this.lastActivityAt = Date.now()
      this.log({ event: 'ws.open', url, ok: true })
      this.startHeartbeat(ws, url)
    })
    ws.on('message', data => {
      if (this.stopped || this.ws !== ws) return
      this.lastActivityAt = Date.now()
      void this.handleRawMessage(data.toString())
    })
    ws.on('ping', () => {
      this.lastActivityAt = Date.now()
      this.log({ event: 'ws.heartbeat.ping_received', url, ok: true })
    })
    ws.on('pong', () => {
      this.lastActivityAt = Date.now()
      this.log({ event: 'ws.heartbeat.pong', url, ok: true })
    })
    ws.on('error', error => {
      this.log({ event: 'ws.error', url, ok: false, error: error instanceof Error ? error.message : String(error) })
    })
    ws.on('close', (code, reason) => {
      this.clearWsTimers()
      const wasCurrent = this.ws === ws
      this.log({
        event: 'ws.close',
        url,
        ok: code === 1000,
        status: code,
        details: { reason: reason.toString() },
      })
      if (wasCurrent) {
        this.ws = null
        this.flightInfo?.resetConnection()
      }
      if (!this.stopped && wasCurrent) {
        this.scheduleReconnect(url)
      }
    })
  }

  private startConnectTimeout(ws: WebSocket, url: string): void {
    this.clearConnectTimeout()
    const timeoutMs = this.config.cabin.flightStateWsConnectTimeoutMs ?? 10_000
    if (timeoutMs <= 0) return
    this.connectTimeoutTimer = setTimeout(() => {
      if (this.stopped || this.ws !== ws || ws.readyState !== WebSocket.CONNECTING) return
      this.log({ event: 'ws.connect.timeout', url, ok: false, error: `connect timeout after ${timeoutMs}ms` })
      this.clearWsTimers()
      this.ws = null
      ws.terminate()
      if (!this.stopped) this.scheduleReconnect(url)
    }, timeoutMs)
    this.connectTimeoutTimer.unref?.()
  }

  private startHeartbeat(ws: WebSocket, url: string): void {
    this.clearHeartbeat()
    const heartbeatIntervalMs = this.config.cabin.flightStateWsHeartbeatIntervalMs ?? 15_000
    if (heartbeatIntervalMs <= 0) return
    this.heartbeatTimer = setInterval(() => {
      if (this.stopped || this.ws !== ws) return
      const idleTimeoutMs = this.config.cabin.flightStateWsIdleTimeoutMs ?? 60_000
      const idleMs = Date.now() - this.lastActivityAt
      if (idleTimeoutMs > 0 && idleMs > idleTimeoutMs) {
        this.log({ event: 'ws.idle.timeout', url, ok: false, error: `no websocket activity for ${idleMs}ms`, details: { idle_ms: idleMs, idle_timeout_ms: idleTimeoutMs } })
        ws.terminate()
        return
      }
      if (ws.readyState !== WebSocket.OPEN) return
      try {
        ws.ping()
        this.log({ event: 'ws.heartbeat.ping', url, ok: true })
      } catch (error) {
        this.log({ event: 'ws.heartbeat.ping_failed', url, ok: false, error: stringifyError(error) })
        ws.terminate()
      }
    }, heartbeatIntervalMs)
    this.heartbeatTimer.unref?.()
  }

  private scheduleReconnect(url: string): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    const minMs = this.config.cabin.flightStateWsReconnectMinMs ?? 3_000
    const maxMs = this.config.cabin.flightStateWsReconnectMaxMs ?? 30_000
    const attempt = this.reconnectAttempts + 1
    this.reconnectAttempts = attempt
    const delayMs = Math.min(Math.max(maxMs, minMs), Math.max(0, minMs) * 2 ** (attempt - 1))
    this.log({ event: 'ws.reconnect.scheduled', url, ok: true, details: { attempt, delay_ms: delayMs } })
    this.reconnectTimer = setTimeout(() => this.connect(), delayMs)
    this.reconnectTimer.unref?.()
  }

  private clearWsTimers(): void {
    this.clearConnectTimeout()
    this.clearHeartbeat()
  }

  private clearConnectTimeout(): void {
    if (this.connectTimeoutTimer) clearTimeout(this.connectTimeoutTimer)
    this.connectTimeoutTimer = null
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
  }

  private async handleRawMessage(raw: string): Promise<void> {
    const requestId = `auto_${randomUUID().replace(/-/g, '').slice(0, 16)}`

    let envelope: unknown
    try {
      envelope = JSON.parse(raw)
    } catch (error) {
      this.log({ event: 'ws.message.invalid_json', requestId, ok: false, error: stringifyError(error) })
      return
    }
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
      this.log({ event: 'ws.message.invalid_envelope', requestId, ok: false, details: { envelope } })
      return
    }
    this.logWsMessage(envelope, raw, requestId)
    try {
      this.healthReports?.handleWsEnvelope(envelope)
    } catch (error) {
      this.log({
        event: 'health_report.ws_handler_failed',
        requestId,
        ok: false,
        error: stringifyError(error),
      })
    }
    const type = String((envelope as Record<string, unknown>).type || '')
    if (type !== 'flight_data') {
      this.log({ event: 'ws.message.ignored', requestId, ok: true, details: { type } })
      return
    }
    const rawContent = (envelope as Record<string, unknown>).content
    if (typeof rawContent !== 'string') {
      this.log({ event: 'flight_data.invalid_content', requestId, ok: false, details: { contentType: typeof rawContent } })
      return
    }
    let content: FlightDataMessage
    try {
      content = JSON.parse(rawContent) as FlightDataMessage
    } catch (error) {
      this.log({ event: 'flight_data.invalid_content_json', requestId, ok: false, error: stringifyError(error) })
      return
    }
    this.log({ event: 'ws.message.parsed', requestId, ok: true, details: { content } })
    if (!content || typeof content !== 'object') return
    this.flightInfo?.ingest(content)
    if (this.config.cabin.automationEnabled) await this.handleFlightData(content, requestId)
  }

  private logWsMessage(envelope: unknown, raw: string, requestId: string): void {
    const record = envelope as Record<string, unknown>
    const type = String(record.type || '')
    const content = parseContent(record.content)
    if (type === 'telemetry' && content?.topic === 'health') {
      const message = objectField(content, 'message')
      this.log({
        event: 'ws.message.raw',
        requestId,
        ok: true,
        details: {
          type,
          topic: 'health',
          seat_no: stringField(content, 'seatNo'),
          frame_count: toNumber(message?.frame_count),
          raw: truncate(raw, 4000),
        },
      })
      return
    }
    this.log({ event: 'ws.message.raw', requestId, ok: true, details: { type, raw: truncate(raw, 4000) } })
  }

  private async handleFlightData(content: FlightDataMessage, requestId: string): Promise<void> {
    if (content.id !== 1021 || content.mavpackettype !== 'CE25_AUTO_GUIDE_DATA') {
      this.log({
        event: 'flight_data.ignored',
        requestId,
        ok: true,
        details: { id: content.id, mavpackettype: content.mavpackettype },
      })
      return
    }
    const phaseCode = readPhaseCode(content)
    if (phaseCode === null) {
      this.log({ event: 'flight_data.missing_phase', requestId, ok: false, details: { afcs_status_data: content.afcs_status_data } })
      return
    }
    const phaseName = mapPhaseName(phaseCode)
    if (this.lastPhaseCode === phaseCode) {
      this.log({ event: 'flight.phase.duplicate', requestId, phaseCode, phaseName, ok: true })
      return
    }
    const previousPhaseCode = this.lastPhaseCode
    this.lastPhaseCode = phaseCode
    const phaseGeneration = ++this.phaseGeneration
    this.log({
      event: 'flight.phase.changed',
      requestId,
      phaseCode,
      phaseName,
      ok: true,
      details: { previous_phase_code: previousPhaseCode, label: PHASE_LABELS[phaseCode] || '未知' },
    })
    await this.enqueuePhaseTask({ requestId, phaseCode, phaseName, phaseGeneration, content })
  }

  private enqueuePhaseTask(input: {
    requestId: string
    phaseCode: number
    phaseName: PhaseName
    phaseGeneration: number
    content: FlightDataMessage
  }): Promise<void> {
    const run = this.phaseTaskQueue
      .catch(() => {})
      .then(() => this.runPhaseTask(input))
    this.phaseTaskQueue = run.catch(error => {
      this.log({
        event: 'phase.task.error',
        requestId: input.requestId,
        phaseCode: input.phaseCode,
        phaseName: input.phaseName,
        ok: false,
        error: stringifyError(error),
      })
    })
    return run
  }

  private async runPhaseTask(input: {
    requestId: string
    phaseCode: number
    phaseName: PhaseName
    phaseGeneration: number
    content: FlightDataMessage
  }): Promise<void> {
    const { requestId, phaseCode, phaseName, phaseGeneration } = input
    if (!shouldRunTask(phaseName)) {
      this.log({ event: 'phase.task.skipped', requestId, phaseCode, phaseName, ok: true })
      return
    }

    const seats = this.resolveSeats()
    const flightId = seats[0]?.flightId || 'AUTO'
    const flightDate = seats[0]?.flightDate || today()
    const aircraftNo = seats[0]?.aircraftNo || this.config.cabin.aircraftNo || null
    const summary = {
      seats: seats.length,
      alerts: 0,
      controls: 0,
      controlFailures: 0,
      statusFailures: 0,
      broadcasts: 0,
      broadcastFailures: 0,
      alertPushes: 0,
      alertPushFailures: 0,
    }
    this.log({
      event: 'seat.registry.loaded',
      requestId,
      aircraftNo,
      flightId,
      flightDate,
      phaseCode,
      phaseName,
      ok: true,
      details: { seats: seats.map(seat => seat.seatNo) },
    })

    let broadcast: BroadcastAsset | null = null
    try {
      broadcast = await this.ensureBroadcast(phaseName, requestId)
    } catch (error) {
      summary.broadcastFailures += 1
      this.log({
        event: 'broadcast.ready.failed',
        requestId,
        aircraftNo,
        flightId,
        flightDate,
        phaseCode,
        phaseName,
        ok: false,
        error: stringifyError(error),
      })
    }
    if (broadcast) {
      this.log({
        event: 'broadcast.ready',
        requestId,
        aircraftNo,
        flightId,
        flightDate,
        phaseCode,
        phaseName,
        ok: true,
        details: broadcast,
      })
      summary.broadcasts += 1
      const sent = await this.sendAudioAllBroadcast({
        requestId,
        aircraftNo,
        flightId,
        flightDate,
        phaseCode,
        phaseName,
        broadcast,
      })
      if (!sent) summary.broadcastFailures += 1
    }

    const cabinControls = await this.checkCabin({ seat: seats[0], requestId, phaseCode, phaseName })
    summary.statusFailures += cabinControls.statusFailures
    for (const control of cabinControls.controls) {
      const result = await this.sendCabinControl(control, requestId, phaseCode, phaseName, aircraftNo, flightId, flightDate)
      summary.controls += 1
      if (!result) summary.controlFailures += 1
    }

    for (const seat of seats) {
      const checks = await this.checkSeat({ seat, requestId, phaseCode, phaseName })
      summary.statusFailures += checks.statusFailures
      for (const problem of checks.problems.filter(problem => this.shouldEmitAlert(seat, phaseCode, problem.type))) {
        summary.alerts += 1
        this.store.createAlert({
          aircraftNo: seat.aircraftNo,
          flightId: seat.flightId,
          flightDate: seat.flightDate,
          phaseCode,
          phaseName,
          seatNo: seat.seatNo,
          alertType: problem.type,
          severity: problem.severity,
          message: problem.message,
          sourceEventId: requestId,
          details: problem.details,
        })
        this.log({
          event: 'alert.created',
          requestId,
          aircraftNo: seat.aircraftNo,
          flightId: seat.flightId,
          flightDate: seat.flightDate,
          phaseCode,
          phaseName,
          seatNo: seat.seatNo,
          ok: true,
          details: { alert_type: problem.type, message: problem.message },
        })
      }
      if (checks.problems.length) {
        summary.alertPushes += 1
        const pushed = await this.sendSeatErrorBroadcast({
          seat,
          problems: checks.problems,
          requestId,
          phaseCode,
          phaseName,
        })
        if (!pushed) summary.alertPushFailures += 1
      }
      for (const control of checks.controls) {
        const result = await this.sendControl(seat, control, requestId, phaseCode, phaseName, phaseGeneration)
        summary.controls += 1
        if (!result) summary.controlFailures += 1
      }
    }

    this.log({
      event: 'phase.task.summary',
      requestId,
      aircraftNo,
      flightId,
      flightDate,
      phaseCode,
      phaseName,
      ok: summary.controlFailures === 0 && summary.statusFailures === 0,
      details: summary,
    })
  }

  private resolveSeats(): CabinManagedSeat[] {
    const managed = this.store.listManagedSeats({ activeOnly: true })
    if (managed.length) return dedupeSeats(managed)
    const configured = parseManagedSeats(this.config.cabin.managedSeats)
    for (const seatNo of configured) {
        this.store.upsertManagedSeat({
          aircraftNo: this.config.cabin.aircraftNo,
          flightId: 'AUTO',
          flightDate: today(),
          seatNo,
        columnNo: seatNo,
      })
    }
    return this.store.listManagedSeats({ flightId: 'AUTO', flightDate: today(), activeOnly: true })
  }

  private seedConfiguredSeats(): void {
    for (const seatNo of parseManagedSeats(this.config.cabin.managedSeats)) {
      this.store.upsertManagedSeat({
        aircraftNo: this.config.cabin.aircraftNo,
        flightId: 'AUTO',
        flightDate: today(),
        seatNo,
        columnNo: seatNo,
      })
    }
  }

  private async checkCabin(input: {
    seat?: CabinManagedSeat
    requestId: string
    phaseCode: number
    phaseName: PhaseName
  }): Promise<{ controls: AutomationControl[]; statusFailures: number }> {
    const controls: AutomationControl[] = []
    const needsCeilingLight = ['taxiing', 'taxi_in', 'takeoff_prepare', 'takeoff', 'descent', 'landing_approach'].includes(input.phaseName)
    if (!needsCeilingLight || !input.seat) return { controls, statusFailures: 0 }

    const status = await this.getHardwareStatus(input.seat, 'ceiling_state', input.requestId, input.phaseCode, input.phaseName)
    if (!status || !hasStatusField(status.data, 'on')) {
      return { controls, statusFailures: 1 }
    }
    if (toBool(status.data.on)) controls.push({ command: 'cabin.ceiling.light', params: { on: 'false' } })
    return { controls, statusFailures: 0 }
  }

  private async checkSeat(input: {
    seat: CabinManagedSeat
    requestId: string
    phaseCode: number
    phaseName: PhaseName
  }): Promise<{
    problems: SeatProblem[]
    controls: AutomationControl[]
    statusFailures: number
  }> {
    const { seat, requestId, phaseCode, phaseName } = input
    const problems: SeatProblem[] = []
    const controls: AutomationControl[] = []
    let statusFailures = 0

    const needsSafety = ['taxiing', 'taxi_in', 'takeoff_prepare', 'takeoff', 'climb', 'descent', 'landing_approach'].includes(phaseName)
    const needsPostureTray = ['taxiing', 'taxi_in', 'takeoff_prepare', 'takeoff', 'descent', 'landing_approach'].includes(phaseName)

    if (needsSafety) {
      const safety = await this.getHardwareStatus(seat, 'safety', requestId, phaseCode, phaseName)
      if (!safety) {
        statusFailures += 1
      } else {
        if (!hasStatusField(safety.data, 'presence')) {
          statusFailures += 1
        } else if (!toBool(safety.data.presence)) {
          problems.push({ type: 'PASSENGER_NOT_PRESENT', severity: 'warning', message: `${seat.seatNo} 座位乘客未在席`, details: safety.data })
        }
        if (!hasStatusField(safety.data, 'seatbelt')) {
          statusFailures += 1
        } else if (!toBool(safety.data.seatbelt)) {
          problems.push({ type: 'SEATBELT_NOT_FASTENED', severity: 'critical', message: `${seat.seatNo} 座位安全带未扣合`, details: safety.data })
        }
      }
    }

    if (phaseCode === 1 || phaseCode === 15) {
      const bag = await this.getHardwareStatus(seat, 'bag', requestId, phaseCode, phaseName)
      if (!bag) {
        statusFailures += 1
      } else if (phaseCode === 1) {
        if (!hasStatusField(bag.data, 'bagLock')) {
          statusFailures += 1
        } else if (!toBool(bag.data.bagLock)) {
          problems.push({
            type: 'BAG_NOT_LOCKED',
            severity: 'critical',
            message: `${seat.seatNo} 座位行李箱未锁定`,
            details: bag.data,
          })
        }
      } else if (!hasStatusField(bag.data, 'higherBag') && !hasStatusField(bag.data, 'lowerBag')) {
        statusFailures += 1
      } else if (toBool(bag.data.higherBag) || toBool(bag.data.lowerBag)) {
        problems.push({
          type: 'BAG_LEFT_BEHIND_POSSIBLE',
          severity: 'warning',
          message: `${seat.seatNo} 座位行李架仍有行李，请记得带走随身行李`,
          details: bag.data,
        })
      }
    }

    if (needsPostureTray) {
      const posture = await this.getHardwareStatus(seat, 'posture', requestId, phaseCode, phaseName)
      if (!posture) {
        statusFailures += 1
      } else if (!hasStatusField(posture.data, 'position') || toNumber(posture.data.position) === null) {
        statusFailures += 1
      } else if (toNumber(posture.data.position) !== 0) {
        problems.push({ type: 'SEAT_NOT_UPRIGHT', severity: 'critical', message: `${seat.seatNo} 座椅未归位`, details: posture.data })
        controls.push({ command: 'seat.cushion', params: { position: '0' } })
      }
      const tray = await this.getHardwareStatus(seat, 'tray', requestId, phaseCode, phaseName)
      if (!tray) {
        statusFailures += 1
      } else if (!hasStatusField(tray.data, 'flipped') || !hasStatusField(tray.data, 'open')) {
        statusFailures += 1
      } else if (toBool(tray.data.flipped)) {
        problems.push({
          type: 'TRAY_NOT_FOLDED',
          severity: 'critical',
          message: `${seat.seatNo} 小桌板仍处于展开状态`,
          details: tray.data,
        })
      } else if (toBool(tray.data.open)) {
        problems.push({ type: 'TRAY_NOT_CLOSED', severity: 'critical', message: `${seat.seatNo} 小桌板未收起`, details: tray.data })
        controls.push({ command: 'seat.tray.close', params: {} })
      }

      const readingLight = await this.getHardwareStatus(seat, 'reading_light', requestId, phaseCode, phaseName)
      if (!readingLight || !hasStatusField(readingLight.data, 'on')) {
        statusFailures += 1
      } else if (toBool(readingLight.data.on)) {
        controls.push({ command: 'seat.light', params: { on: 'false' } })
      }
    }

    return { problems, controls, statusFailures }
  }

  private shouldEmitAlert(seat: CabinManagedSeat, phaseCode: number, alertType: string): boolean {
    const key = [seat.aircraftNo || this.config.cabin.aircraftNo || '', seat.flightId, seat.flightDate, seat.seatNo, phaseCode, alertType].join('|')
    if (this.emittedAlertKeys.has(key)) return false
    this.emittedAlertKeys.add(key)
    return true
  }

  private async getHardwareStatus(
    seat: CabinManagedSeat,
    key: HardwareStatusKey,
    requestId: string,
    phaseCode: number,
    phaseName: PhaseName,
  ): Promise<HardwareStatus | null> {
    const baseUrl = this.config.cabin.controlBaseUrl?.replace(/\/+$/, '')
    if (!baseUrl) {
      this.log({ event: 'hardware.status.not_configured', requestId, phaseCode, phaseName, seatNo: seat.seatNo, ok: false })
      return null
    }
    const target = key === 'glass_state' || key === 'ceiling_state' ? 'cabin' : seat.seatNo
    const globalLights = key === 'ceiling_state'
    const aircraft = seat.aircraftNo || this.config.cabin.aircraftNo
    const url = new URL(baseUrl + (globalLights ? '/admin-api/tcp/state/cabin/light' : '/admin-api/tcp/hardware/status'))
    if (globalLights) {
      if (!aircraft) return null
      url.searchParams.set('aircraftNo', aircraft)
    } else {
      url.searchParams.set('target', target)
      url.searchParams.set('key', key)
    }
    const start = Date.now()
    this.log({
      event: 'hardware.status.request',
      requestId,
      aircraftNo: seat.aircraftNo,
      flightId: seat.flightId,
      flightDate: seat.flightDate,
      phaseCode,
      phaseName,
      seatNo: seat.seatNo,
      method: 'GET',
      url: url.toString(),
      ok: true,
    })
    try {
      const response = await fetchWithTimeout(fetch, url, {
        method: 'GET',
        headers: this.config.cabin.controlAuth ? { Authorization: this.config.cabin.controlAuth } : {},
      }, this.config.cabin.controlTimeoutMs ?? 10_000, 'hardware status')
      const payload = await parseResponse(response)
      this.log({
        event: 'hardware.status.response',
        requestId,
        aircraftNo: seat.aircraftNo,
        flightId: seat.flightId,
        flightDate: seat.flightDate,
        phaseCode,
        phaseName,
        seatNo: seat.seatNo,
        method: 'GET',
        url: url.toString(),
        status: response.status,
        ok: response.ok && isOkEnvelope(payload),
        elapsedMs: Date.now() - start,
        details: { payload },
      })
      if (!response.ok || !isOkEnvelope(payload)) return null
      if (globalLights && aircraft) {
        const light = lightState(payload, aircraft, 0)
        if (light?.lightOpen === undefined) return null
        return { aircraftNo: aircraft, target, key, data: { on: light.lightOpen === 1 } }
      }
      const data = objectField(payload, 'data')
      if (!data) return null
      return {
        aircraftNo: stringField(data, 'aircraftNo'),
        target: stringField(data, 'target') || target,
        key: stringField(data, 'key') || key,
        data: objectField(data, 'data') || {},
        lastUpdateTime: toNumber((data as Record<string, unknown>).lastUpdateTime) ?? undefined,
      }
    } catch (error) {
      this.log({
        event: 'hardware.status.error',
        requestId,
        aircraftNo: seat.aircraftNo,
        flightId: seat.flightId,
        flightDate: seat.flightDate,
        phaseCode,
        phaseName,
        seatNo: seat.seatNo,
        method: 'GET',
        url: url.toString(),
        ok: false,
        elapsedMs: Date.now() - start,
        error: stringifyError(error),
      })
      return null
    }
  }

  private async sendControl(
    seat: CabinManagedSeat,
    control: AutomationControl,
    requestId: string,
    phaseCode: number,
    phaseName: PhaseName,
    phaseGeneration: number,
  ): Promise<boolean> {
    const ok = await this.dispatchSeatControl(seat, control, requestId, phaseCode, phaseName, 'initial')
    if (!ok) return false
    if (isDelayedSeatControl(control)) {
      this.scheduleDelayedSeatControlVerification({
        seat,
        control,
        requestId,
        phaseCode,
        phaseName,
        phaseGeneration,
      })
      return true
    }
    return this.verifySeatControl(seat, control, requestId, phaseCode, phaseName)
  }

  private async dispatchSeatControl(
    seat: CabinManagedSeat,
    control: AutomationControl,
    requestId: string,
    phaseCode: number,
    phaseName: PhaseName,
    attempt: 'initial' | 'retry',
  ): Promise<boolean> {
    const baseUrl = this.config.cabin.controlBaseUrl?.replace(/\/+$/, '')
    if (!baseUrl) return false
    const path = control.command === 'seat.cushion'
      ? '/admin-api/tcp-client/cmd/seat/cushion'
      : control.command === 'seat.tray.close'
        ? '/admin-api/tcp-client/cmd/seat/tray/close'
        : '/admin-api/tcp-client/cmd/seat/light'
    const url = new URL(`${baseUrl}${path}`)
    url.searchParams.set('seatNo', seat.seatNo)
    for (const [key, value] of Object.entries(control.params)) {
      url.searchParams.set(key, value)
    }
    const start = Date.now()
    this.log({
      event: 'hardware.control.request',
      requestId,
      aircraftNo: seat.aircraftNo,
      flightId: seat.flightId,
      flightDate: seat.flightDate,
      phaseCode,
      phaseName,
      seatNo: seat.seatNo,
      method: 'POST',
      url: url.toString(),
      ok: true,
      details: { command: control.command, attempt },
    })
    try {
      const response = await fetchWithTimeout(fetch, url, {
        method: 'POST',
        headers: this.config.cabin.controlAuth ? { Authorization: this.config.cabin.controlAuth } : {},
      }, this.config.cabin.controlTimeoutMs ?? 10_000, 'hardware control')
      const payload = await parseResponse(response)
      const ok = response.ok && isOkEnvelope(payload)
      this.log({
        event: 'hardware.control.response',
        requestId,
        aircraftNo: seat.aircraftNo,
        flightId: seat.flightId,
        flightDate: seat.flightDate,
        phaseCode,
        phaseName,
        seatNo: seat.seatNo,
        method: 'POST',
        url: url.toString(),
        status: response.status,
        ok,
        elapsedMs: Date.now() - start,
        details: { command: control.command, attempt, payload },
      })
      if (!ok) {
        this.recordSeatAlert(seat, phaseCode, phaseName, 'HARDWARE_CONTROL_FAILED', `${seat.seatNo} ${control.command} 指令下发失败`, requestId, { payload })
        return false
      }
      return true
    } catch (error) {
      this.recordSeatAlert(seat, phaseCode, phaseName, 'HARDWARE_CONTROL_FAILED', `${seat.seatNo} ${control.command} 指令下发异常`, requestId, { error: stringifyError(error), command: control.command })
      this.log({
        event: 'hardware.control.error',
        requestId,
        aircraftNo: seat.aircraftNo,
        flightId: seat.flightId,
        flightDate: seat.flightDate,
        phaseCode,
        phaseName,
        seatNo: seat.seatNo,
        method: 'POST',
        url: url.toString(),
        ok: false,
        elapsedMs: Date.now() - start,
        error: stringifyError(error),
        details: { command: control.command, attempt },
      })
      return false
    }
  }

  private scheduleDelayedSeatControlVerification(input: {
    seat: CabinManagedSeat
    control: DelayedSeatControl
    requestId: string
    phaseCode: number
    phaseName: PhaseName
    phaseGeneration: number
  }): void {
    const { seat, control, requestId, phaseCode, phaseName, phaseGeneration } = input
    const key = delayedControlKey(seat, control)
    const existing = this.pendingSeatControlVerifications.get(key)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      if (this.pendingSeatControlVerifications.get(key) !== timer) return
      this.pendingSeatControlVerifications.delete(key)
      void this.verifyAndRetrySeatControl(input).catch(error => {
        this.log({
          event: 'hardware.control.delayed_verify_error',
          requestId,
          aircraftNo: seat.aircraftNo,
          flightId: seat.flightId,
          flightDate: seat.flightDate,
          phaseCode,
          phaseName,
          seatNo: seat.seatNo,
          ok: false,
          error: stringifyError(error),
          details: { command: control.command },
        })
      })
    }, Math.max(0, this.seatControlVerifyDelayMs))
    timer.unref?.()
    this.pendingSeatControlVerifications.set(key, timer)
    this.log({
      event: 'hardware.control.delayed_verify_scheduled',
      requestId,
      aircraftNo: seat.aircraftNo,
      flightId: seat.flightId,
      flightDate: seat.flightDate,
      phaseCode,
      phaseName,
      seatNo: seat.seatNo,
      ok: true,
      details: { command: control.command, delay_ms: this.seatControlVerifyDelayMs, phase_generation: phaseGeneration },
    })
  }

  private async verifyAndRetrySeatControl(input: {
    seat: CabinManagedSeat
    control: DelayedSeatControl
    requestId: string
    phaseCode: number
    phaseName: PhaseName
    phaseGeneration: number
  }): Promise<void> {
    const { seat, control, requestId, phaseCode, phaseName, phaseGeneration } = input
    if (this.stopped) return
    if (!this.isDelayedControlPhaseCurrent(input)) return
    if (!requiresDelayedSeatControl(phaseName, control.command)) {
      this.log({
        event: 'hardware.control.delayed_verify_cancelled',
        requestId,
        aircraftNo: seat.aircraftNo,
        flightId: seat.flightId,
        flightDate: seat.flightDate,
        phaseCode,
        phaseName,
        seatNo: seat.seatNo,
        ok: true,
        details: { command: control.command, reason: 'control_not_required_for_current_phase' },
      })
      return
    }

    const key: HardwareStatusKey = control.command === 'seat.cushion' ? 'posture' : 'tray'
    const status = await this.getHardwareStatus(seat, key, requestId, phaseCode, phaseName)
    if (!this.isDelayedControlPhaseCurrent(input)) return
    const evaluation = evaluateDelayedSeatControl(control, status)
    if (evaluation === 'reached') {
      this.log({
        event: 'hardware.control.delayed_verify_success',
        requestId,
        aircraftNo: seat.aircraftNo,
        flightId: seat.flightId,
        flightDate: seat.flightDate,
        phaseCode,
        phaseName,
        seatNo: seat.seatNo,
        ok: true,
        details: { command: control.command, key, status: status?.data ?? null },
      })
      return
    }
    if (evaluation !== 'retry') {
      this.log({
        event: 'hardware.control.delayed_verify_skipped',
        requestId,
        aircraftNo: seat.aircraftNo,
        flightId: seat.flightId,
        flightDate: seat.flightDate,
        phaseCode,
        phaseName,
        seatNo: seat.seatNo,
        ok: false,
        details: { command: control.command, key, reason: evaluation, status: status?.data ?? null },
      })
      return
    }

    this.recordSeatAlert(
      seat,
      phaseCode,
      phaseName,
      'HARDWARE_STATE_NOT_REACHED',
      `${seat.seatNo} ${control.command} 执行 20 秒后状态未达到目标，已重试一次`,
      requestId,
      { command: control.command, status: status?.data ?? null, retry: 1 },
    )
    this.log({
      event: 'hardware.control.delayed_retry',
      requestId,
      aircraftNo: seat.aircraftNo,
      flightId: seat.flightId,
      flightDate: seat.flightDate,
      phaseCode,
      phaseName,
      seatNo: seat.seatNo,
      ok: true,
      details: { command: control.command, key, status: status?.data ?? null, retry: 1 },
    })
    await this.dispatchSeatControl(seat, control, requestId, phaseCode, phaseName, 'retry')
  }

  private isDelayedControlPhaseCurrent(input: {
    seat: CabinManagedSeat
    control: DelayedSeatControl
    requestId: string
    phaseCode: number
    phaseName: PhaseName
    phaseGeneration: number
  }): boolean {
    const { seat, control, requestId, phaseCode, phaseName, phaseGeneration } = input
    if (phaseGeneration === this.phaseGeneration && phaseCode === this.lastPhaseCode) return true
    this.log({
      event: 'hardware.control.delayed_verify_cancelled',
      requestId,
      aircraftNo: seat.aircraftNo,
      flightId: seat.flightId,
      flightDate: seat.flightDate,
      phaseCode,
      phaseName,
      seatNo: seat.seatNo,
      ok: true,
      details: {
        command: control.command,
        reason: 'flight_phase_changed',
        current_phase_code: this.lastPhaseCode,
        scheduled_phase_generation: phaseGeneration,
        current_phase_generation: this.phaseGeneration,
      },
    })
    return false
  }

  private async sendCabinControl(
    control: AutomationControl,
    requestId: string,
    phaseCode: number,
    phaseName: PhaseName,
    aircraftNo: string | null,
    flightId: string,
    flightDate: string,
  ): Promise<boolean> {
    const baseUrl = this.config.cabin.controlBaseUrl?.replace(/\/+$/, '')
    if (!baseUrl) return false
    const url = new URL(`${baseUrl}/admin-api/tcp-client/cmd/cabin/ceiling/light`)
    for (const [key, value] of Object.entries(control.params)) url.searchParams.set(key, value)
    const start = Date.now()
    this.log({
      event: 'hardware.control.request',
      requestId,
      aircraftNo,
      flightId,
      flightDate,
      phaseCode,
      phaseName,
      method: 'POST',
      url: url.toString(),
      ok: true,
      details: { command: control.command },
    })
    try {
      const response = await fetchWithTimeout(fetch, url, {
        method: 'POST',
        headers: this.config.cabin.controlAuth ? { Authorization: this.config.cabin.controlAuth } : {},
      }, this.config.cabin.controlTimeoutMs ?? 10_000, 'cabin ceiling control')
      const payload = await parseResponse(response)
      const ok = response.ok && isOkEnvelope(payload)
      this.log({
        event: 'hardware.control.response',
        requestId,
        aircraftNo,
        flightId,
        flightDate,
        phaseCode,
        phaseName,
        method: 'POST',
        url: url.toString(),
        status: response.status,
        ok,
        elapsedMs: Date.now() - start,
        details: { command: control.command, payload },
      })
      if (!ok && this.shouldEmitAlert({ aircraftNo, flightId, flightDate, seatNo: 'cabin' } as CabinManagedSeat, phaseCode, 'HARDWARE_CONTROL_FAILED')) {
        this.store.createAlert({
          aircraftNo,
          flightId,
          flightDate,
          phaseCode,
          phaseName,
          seatNo: null,
          alertType: 'HARDWARE_CONTROL_FAILED',
          severity: 'critical',
          message: `客舱顶灯关闭指令下发失败`,
          sourceEventId: requestId,
          details: { payload, command: control.command },
        })
      }
      if (!ok) return false
      return this.verifyCabinControl(requestId, phaseCode, phaseName, aircraftNo, flightId, flightDate)
    } catch (error) {
      if (this.shouldEmitAlert({ aircraftNo, flightId, flightDate, seatNo: 'cabin' } as CabinManagedSeat, phaseCode, 'HARDWARE_CONTROL_FAILED')) {
        this.store.createAlert({
          aircraftNo,
          flightId,
          flightDate,
          phaseCode,
          phaseName,
          seatNo: null,
          alertType: 'HARDWARE_CONTROL_FAILED',
          severity: 'critical',
          message: `客舱顶灯关闭指令下发异常`,
          sourceEventId: requestId,
          details: { error: stringifyError(error), command: control.command },
        })
      }
      this.log({
        event: 'hardware.control.error',
        requestId,
        aircraftNo,
        flightId,
        flightDate,
        phaseCode,
        phaseName,
        method: 'POST',
        url: url.toString(),
        ok: false,
        elapsedMs: Date.now() - start,
        error: stringifyError(error),
        details: { command: control.command },
      })
      return false
    }
  }

  private recordSeatAlert(
    seat: CabinManagedSeat,
    phaseCode: number,
    phaseName: PhaseName,
    alertType: string,
    message: string,
    requestId: string,
    details: Record<string, unknown>,
  ): void {
    if (!this.shouldEmitAlert(seat, phaseCode, alertType)) return
    this.store.createAlert({
      aircraftNo: seat.aircraftNo,
      flightId: seat.flightId,
      flightDate: seat.flightDate,
      phaseCode,
      phaseName,
      seatNo: seat.seatNo,
      alertType,
      severity: 'critical',
      message,
      sourceEventId: requestId,
      details,
    })
  }

  private async verifySeatControl(
    seat: CabinManagedSeat,
    control: AutomationControl,
    requestId: string,
    phaseCode: number,
    phaseName: PhaseName,
  ): Promise<boolean> {
    const key: HardwareStatusKey = control.command === 'seat.cushion'
      ? 'posture'
      : control.command === 'seat.tray.close'
        ? 'tray'
        : 'reading_light'
    const status = await this.getHardwareStatus(seat, key, requestId, phaseCode, phaseName)
    const reached = key === 'posture'
      ? status !== null && hasStatusField(status.data, 'position') && toNumber(status.data.position) === 0
      : key === 'tray'
        ? status !== null && hasStatusField(status.data, 'open') && hasStatusField(status.data, 'flipped') && !toBool(status.data.open) && !toBool(status.data.flipped)
        : status !== null && hasStatusField(status.data, 'on') && !toBool(status.data.on)
    if (reached) return true
    this.recordSeatAlert(
      seat,
      phaseCode,
      phaseName,
      'HARDWARE_STATE_NOT_REACHED',
      `${seat.seatNo} ${control.command} 执行后状态未达到目标`,
      requestId,
      { command: control.command, status: status?.data ?? null },
    )
    this.log({
      event: 'hardware.control.verify_failed',
      requestId,
      aircraftNo: seat.aircraftNo,
      flightId: seat.flightId,
      flightDate: seat.flightDate,
      phaseCode,
      phaseName,
      seatNo: seat.seatNo,
      ok: false,
      details: { command: control.command, key, status: status?.data ?? null },
    })
    return false
  }

  private async verifyCabinControl(
    requestId: string,
    phaseCode: number,
    phaseName: PhaseName,
    aircraftNo: string | null,
    flightId: string,
    flightDate: string,
  ): Promise<boolean> {
    const seat = { aircraftNo, flightId, flightDate, seatNo: 'cabin' } as CabinManagedSeat
    const status = await this.getHardwareStatus(seat, 'ceiling_state', requestId, phaseCode, phaseName)
    if (status && hasStatusField(status.data, 'on') && !toBool(status.data.on)) return true
    if (this.shouldEmitAlert(seat, phaseCode, 'HARDWARE_STATE_NOT_REACHED')) {
      this.store.createAlert({
        aircraftNo,
        flightId,
        flightDate,
        phaseCode,
        phaseName,
        seatNo: null,
        alertType: 'HARDWARE_STATE_NOT_REACHED',
        severity: 'critical',
        message: '客舱顶灯执行后状态未达到关闭目标',
        sourceEventId: requestId,
        details: { command: 'cabin.ceiling.light', status: status?.data ?? null },
      })
    }
    this.log({
      event: 'hardware.control.verify_failed',
      requestId,
      aircraftNo,
      flightId,
      flightDate,
      phaseCode,
      phaseName,
      ok: false,
      details: { command: 'cabin.ceiling.light', key: 'ceiling_state', status: status?.data ?? null },
    })
    return false
  }

  private async ensureBroadcast(phaseName: PhaseName, requestId: string): Promise<BroadcastAsset | null> {
    const spec = BROADCAST_SPECS[phaseName]
    if (!spec) return null
    const text = `${spec.zh}\n\n${spec.en}`
    const cacheKey = createBroadcastCacheKey({
      phaseName,
      title: spec.title,
      text,
      model: this.config.cabin.ttsModel,
      voice: this.config.cabin.ttsVoice,
      language: this.config.cabin.ttsLanguage,
      version: this.config.cabin.broadcastTtsVersion || 'flight-phase-v1',
      endpoint: this.config.cabin.ttsUrl,
      generation: ttsGenerationOptions(this.config.cabin),
      deterministicRequired: this.config.cabin.ttsDeterministicRequired === true,
    })
    const existing = this.ttsInflight.get(cacheKey)
    if (existing) return existing
    const promise = this.ensureBroadcastAudioFile({
      phaseName,
      title: spec.title,
      text,
      cacheKey,
      requestId,
    })
    this.ttsInflight.set(cacheKey, promise)
    try {
      return await promise
    } finally {
      this.ttsInflight.delete(cacheKey)
    }
  }

  private async ensureBroadcastAudioFile(input: {
    phaseName: PhaseName
    title: string
    text: string
    cacheKey: string
    requestId: string
  }): Promise<BroadcastAsset> {
    const { phaseName, title, text, cacheKey, requestId } = input
    const filename = `${phaseName}_${cacheKey.slice(0, 12)}.wav`
    const dir = this.config.cabin.broadcastTtsCacheDir || join(this.config.rootDir, 'cabin-broadcasts')
    const file = join(dir, filename)
    const baseUrl = this.config.cabin.broadcastBaseUrl?.replace(/\/+$/, '')
    const url = baseUrl
      ? `${baseUrl}/${filename}`
      : `/v1/cabin/broadcasts/${filename}`
    try {
      await access(file)
      const fileStat = await stat(file)
      if (fileStat.size <= 0) throw new Error('empty cached audio')
      this.log({
        event: 'broadcast.tts.cache_hit',
        requestId,
        phaseName,
        ok: true,
        details: { file, url, cache_key: cacheKey, text_hash: cacheKey.slice(0, 12), title },
      })
      return { file, url, text, title, cacheKey, cacheHit: true }
    } catch {}

    await mkdir(dir, { recursive: true })
    const start = Date.now()
    this.log({
      event: 'broadcast.tts.request',
      requestId,
      phaseName,
      method: 'POST',
      url: this.config.cabin.ttsUrl,
      ok: true,
      details: {
        model: this.config.cabin.ttsModel,
        voice: this.config.cabin.ttsVoice,
        language: this.config.cabin.ttsLanguage,
        cache_key: cacheKey,
        input_chars: text.length,
      },
    })
    try {
      const { response, audio } = await withDeadline(async signal => {
        const response = await fetch(this.config.cabin.ttsUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(this.config.cabin.ttsApiKey
              ? { authorization: `Bearer ${this.config.cabin.ttsApiKey}` }
              : {}),
          },
          body: JSON.stringify({
            model: this.config.cabin.ttsModel,
            voice: this.config.cabin.ttsVoice,
            input: speechText(text),
            response_format: 'wav',
            [isQwenTts(this.config.cabin.ttsModel) ? 'lang_code' : 'language']: this.config.cabin.ttsLanguage,
            ...ttsGenerationOptions(this.config.cabin),
          }),
          signal,
        })
        if (!response.ok) {
          const errorText = await response.text()
          this.log({
            event: 'broadcast.tts.failed',
            requestId,
            phaseName,
            method: 'POST',
            url: this.config.cabin.ttsUrl,
            status: response.status,
            ok: false,
            elapsedMs: Date.now() - start,
            error: errorText,
            details: { cache_key: cacheKey },
          })
          throw new Error(`TTS request failed: ${response.status} ${errorText}`)
        }
        const audio = Buffer.from(await response.arrayBuffer())
        assertTtsBackend(response, this.config.cabin)
        if (!audio.length) throw new Error('TTS response was empty')
        if (isQwenTts(this.config.cabin.ttsModel) && !wavMetadata(audio)) throw new Error('TTS returned invalid PCM WAV audio')
        return { response, audio }
      }, this.config.cabin.ttsTimeoutMs ?? 30000, 'broadcast TTS')
      const metadataFile = join(dir, `${phaseName}_${cacheKey.slice(0, 12)}.json`)
      const tmpSuffix = `${process.pid}.${Date.now()}.tmp`
      const tmpAudioFile = `${file}.${tmpSuffix}`
      const tmpMetadataFile = `${metadataFile}.${tmpSuffix}`
      await writeFile(tmpAudioFile, audio)
      await writeFile(tmpMetadataFile, JSON.stringify({
        title,
        text,
        cacheKey,
        model: this.config.cabin.ttsModel,
        voice: this.config.cabin.ttsVoice,
        language: this.config.cabin.ttsLanguage,
        version: this.config.cabin.broadcastTtsVersion || 'flight-phase-v1',
        contentType: response.headers.get('content-type') || 'audio/wav',
        generatedAt: new Date().toISOString(),
        audioSha256: audioSha256(audio),
        audioFormat: wavMetadata(audio),
        generation: ttsGenerationOptions(this.config.cabin),
      }, null, 2), 'utf8')
      await rename(tmpAudioFile, file)
      await rename(tmpMetadataFile, metadataFile)
      this.log({
        event: 'broadcast.tts.generated',
        requestId,
        phaseName,
        method: 'POST',
        url: this.config.cabin.ttsUrl,
        status: response.status,
        ok: true,
        elapsedMs: Date.now() - start,
        details: { file, cache_key: cacheKey, audio_bytes: audio.length, audio_sha256: audioSha256(audio), audio_format: wavMetadata(audio), title },
      })
      return { file, url, text, title, cacheKey, cacheHit: false }
    } catch (error) {
      if (!(error instanceof Error && error.message.startsWith('TTS request failed:'))) {
        this.log({
          event: 'broadcast.tts.error',
          requestId,
          phaseName,
          method: 'POST',
          url: this.config.cabin.ttsUrl,
          ok: false,
          elapsedMs: Date.now() - start,
          error: stringifyError(error),
          details: { cache_key: cacheKey },
        })
      }
      throw error
    }
  }

  private async sendAudioAllBroadcast(input: {
    requestId: string
    aircraftNo: string | null
    flightId: string
    flightDate: string | null
    phaseCode: number
    phaseName: PhaseName
    broadcast: BroadcastAsset
  }): Promise<boolean> {
    const { requestId, aircraftNo, flightId, flightDate, phaseCode, phaseName, broadcast } = input
    if (!aircraftNo) {
      this.log({
        event: 'broadcast.audio_all.skipped',
        requestId,
        flightId,
        flightDate,
        phaseCode,
        phaseName,
        ok: false,
        error: 'aircraftNo is required',
        details: { title: broadcast.title, cache_key: broadcast.cacheKey },
      })
      return false
    }
    this.log({
      event: 'broadcast.audio_all.request',
      requestId,
      aircraftNo,
      flightId,
      flightDate,
      phaseCode,
      phaseName,
      method: 'POST',
      ok: true,
      details: { title: broadcast.title, file: broadcast.file, cache_key: broadcast.cacheKey },
    })
    const result = await this.broadcastClient.sendAudioAll({
      aircraftNo,
      title: broadcast.title,
      filePath: broadcast.file,
    })
    this.log({
      event: result.ok ? 'broadcast.audio_all.success' : result.skipped ? 'broadcast.audio_all.skipped' : 'broadcast.audio_all.failed',
      requestId,
      aircraftNo,
      flightId,
      flightDate,
      phaseCode,
      phaseName,
      method: 'POST',
      url: result.url,
      status: result.status,
      ok: result.ok,
      elapsedMs: result.elapsedMs,
      error: result.error,
      details: {
        title: broadcast.title,
        file: broadcast.file,
        cache_key: broadcast.cacheKey,
        payload: result.payload,
      },
    })
    return result.ok
  }

  private async sendSeatErrorBroadcast(input: {
    seat: CabinManagedSeat
    problems: SeatProblem[]
    requestId: string
    phaseCode: number
    phaseName: PhaseName
  }): Promise<boolean> {
    const { seat, problems, requestId, phaseCode, phaseName } = input
    const aircraftNo = seat.aircraftNo || this.config.cabin.aircraftNo || null
    if (!aircraftNo) {
      this.log({
        event: 'broadcast.error_seat.skipped',
        requestId,
        flightId: seat.flightId,
        flightDate: seat.flightDate,
        phaseCode,
        phaseName,
        seatNo: seat.seatNo,
        ok: false,
        error: 'aircraftNo is required',
        details: { alert_types: problems.map(problem => problem.type) },
      })
      return false
    }
    const content = `${seat.seatNo} 座位安全检查异常：${problems.map(describeSeatProblem).join('；')}。`
    const contentEN = `${seat.seatNo} seat safety check abnormal: ${problems.map(describeSeatProblemEN).join('; ')}.`
    this.log({
      event: 'broadcast.error_seat.request',
      requestId,
      aircraftNo,
      flightId: seat.flightId,
      flightDate: seat.flightDate,
      phaseCode,
      phaseName,
      seatNo: seat.seatNo,
      method: 'POST',
      ok: true,
      details: { title: '座位告警', content, contentEN, alert_types: problems.map(problem => problem.type) },
    })
    const result = await this.broadcastClient.sendErrorSeat({
      aircraftNo,
      seatNo: seat.seatNo,
      title: '座位告警',
      content,
      contentEN,
    })
    this.log({
      event: result.ok ? 'broadcast.error_seat.success' : result.skipped ? 'broadcast.error_seat.skipped' : 'broadcast.error_seat.failed',
      requestId,
      aircraftNo,
      flightId: seat.flightId,
      flightDate: seat.flightDate,
      phaseCode,
      phaseName,
      seatNo: seat.seatNo,
      method: 'POST',
      url: result.url,
      status: result.status,
      ok: result.ok,
      elapsedMs: result.elapsedMs,
      error: result.error,
      details: {
        title: '座位告警',
        alert_types: problems.map(problem => problem.type),
        payload: result.payload,
      },
    })
    return result.ok
  }

  private log(event: AutomationLogEvent): void {
    const payload = {
      time: new Date().toISOString(),
      ...event,
    }
    void appendJsonLine(this.logFile, payload)
  }
}

export function mapPhaseName(code: number): PhaseName {
  if (code === 1) return 'taxi_in'
  if (code === 16) return 'taxiing'
  if (code === 2) return 'takeoff_prepare'
  if (code === 3 || code === 4) return 'takeoff'
  if (code === 5 || code === 6) return 'climb'
  if (code === 7) return 'cruise'
  if (code === 8) return 'descent'
  if (code >= 9 && code <= 14) return 'landing_approach'
  if (code === 15) return 'landing_complete'
  if (code === 17) return 'go_around'
  return 'unknown'
}

function shouldRunTask(phaseName: PhaseName): boolean {
  return ['taxi_in', 'taxiing', 'takeoff_prepare', 'takeoff', 'climb', 'descent', 'landing_approach', 'landing_complete'].includes(phaseName)
}

function isDelayedSeatControl(control: AutomationControl): control is DelayedSeatControl {
  return control.command === 'seat.cushion' || control.command === 'seat.tray.close'
}

function requiresDelayedSeatControl(phaseName: PhaseName, command: DelayedSeatControl['command']): boolean {
  if (command !== 'seat.cushion' && command !== 'seat.tray.close') return false
  return ['taxi_in', 'taxiing', 'takeoff_prepare', 'takeoff', 'descent', 'landing_approach'].includes(phaseName)
}

function delayedControlKey(seat: CabinManagedSeat, control: DelayedSeatControl): string {
  return [seat.aircraftNo || '', seat.flightId, seat.flightDate, seat.seatNo, control.command].join('|')
}

function evaluateDelayedSeatControl(
  control: DelayedSeatControl,
  status: HardwareStatus | null,
): 'reached' | 'retry' | 'status_unavailable' | 'tray_not_folded' {
  if (!status) return 'status_unavailable'
  if (control.command === 'seat.cushion') {
    if (!hasStatusField(status.data, 'position') || toNumber(status.data.position) === null) return 'status_unavailable'
    return toNumber(status.data.position) === 0 ? 'reached' : 'retry'
  }
  if (!hasStatusField(status.data, 'open') || !hasStatusField(status.data, 'flipped')) return 'status_unavailable'
  if (toBool(status.data.flipped)) return 'tray_not_folded'
  return toBool(status.data.open) ? 'retry' : 'reached'
}

function readPhaseCode(content: FlightDataMessage): number | null {
  const raw = Array.isArray(content.afcs_status_data) ? content.afcs_status_data[7] : undefined
  const code = typeof raw === 'number' ? raw : Number.parseInt(String(raw), 10)
  return Number.isFinite(code) ? code : null
}

function parseManagedSeats(value?: string): string[] {
  if (!value) return []
  return [...new Set(value.split(',').map(item => item.trim()).filter(Boolean))]
}

function dedupeSeats(seats: CabinManagedSeat[]): CabinManagedSeat[] {
  const seen = new Set<string>()
  const result: CabinManagedSeat[] = []
  for (const seat of seats) {
    const key = seat.seatNo
    if (seen.has(key)) continue
    seen.add(key)
    result.push(seat)
  }
  return result
}

function objectField(input: unknown, key: string): Record<string, unknown> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const value = (input as Record<string, unknown>)[key]
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function parseContent(content: unknown): Record<string, unknown> | null {
  if (typeof content === 'string') {
    try {
      const parsed = JSON.parse(content) as unknown
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : null
    } catch {
      return null
    }
  }
  return content && typeof content === 'object' && !Array.isArray(content)
    ? content as Record<string, unknown>
    : null
}

function stringField(input: unknown, key: string): string | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const value = (input as Record<string, unknown>)[key]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function isOkEnvelope(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return true
  const code = (payload as Record<string, unknown>).code
  return code === undefined || code === 0 || code === '0'
}

async function parseResponse(response: Response): Promise<unknown> {
  const text = await response.text()
  if (!text) return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

function toBool(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') return /^(true|1|yes|on|扣合|已扣|在席)$/i.test(value.trim())
  return false
}

function hasStatusField(data: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(data, key)
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function describeSeatProblem(problem: SeatProblem): string {
  switch (problem.type) {
    case 'PASSENGER_NOT_PRESENT':
      return '乘客未在席'
    case 'SEATBELT_NOT_FASTENED':
      return '安全带未扣合'
    case 'SEAT_NOT_UPRIGHT':
      return '座椅未归位'
    case 'TRAY_NOT_CLOSED':
      return '小桌板未收起'
    case 'TRAY_NOT_FOLDED':
      return '小桌板仍处于展开状态'
    case 'BAG_NOT_LOCKED':
      return '行李箱未锁定'
    case 'BAG_LEFT_BEHIND_POSSIBLE':
      return '请带走随身行李'
    default:
      return problem.message
  }
}

function describeSeatProblemEN(problem: SeatProblem): string {
  switch (problem.type) {
    case 'PASSENGER_NOT_PRESENT':
      return 'passenger is not seated'
    case 'SEATBELT_NOT_FASTENED':
      return 'seat belt is not fastened'
    case 'SEAT_NOT_UPRIGHT':
      return 'seat back is not upright'
    case 'TRAY_NOT_CLOSED':
      return 'tray table is not stowed'
    case 'TRAY_NOT_FOLDED':
      return 'tray table is still unfolded'
    case 'BAG_NOT_LOCKED':
      return 'baggage compartment is not locked'
    case 'BAG_LEFT_BEHIND_POSSIBLE':
      return 'please take your personal belongings'
    default:
      return problem.message
  }
}

function today(): string {
  return new Date().toISOString().slice(0, 10)
}

async function appendJsonLine(file: string, payload: Record<string, unknown>): Promise<void> {
  try {
    await mkdir(dirname(file), { recursive: true })
    await rotateJsonLineLog(file, MAX_AUTOMATION_LOG_BYTES)
    await appendFile(file, `${JSON.stringify(payload)}\n`, 'utf8')
  } catch (error) {
    console.warn('[CabinFlightAutomation] Failed to write automation log:', error)
  }
}

async function rotateJsonLineLog(file: string, maxBytes: number): Promise<void> {
  if (maxBytes <= 0) return
  try {
    const info = await stat(file)
    if (info.size < maxBytes) return
    const rotated = `${file}.${new Date().toISOString().replace(/[:.]/g, '-')}`
    await rename(file, rotated)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}...` : value
}

function stringifyError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function createBroadcastCacheKey(input: {
  phaseName: string
  title: string
  text: string
  model: string
  voice: string
  language: string
  version: string
  endpoint?: string
  generation?: Record<string, string | number>
}): string {
  return createHash('sha256')
    .update(JSON.stringify(input))
    .digest('hex')
}
