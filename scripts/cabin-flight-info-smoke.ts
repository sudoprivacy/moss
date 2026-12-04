import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { WebSocketServer, type WebSocket } from 'ws'

const root = await mkdtemp(join(tmpdir(), 'moss-flight-info-'))
process.env.MOSS_HOME = root
const { createCabinApi } = await import('../src/server/cabin/api.js')
const { CabinFlightAutomation } = await import('../src/server/cabin/automation.js')
const { FlightInfo } = await import('../src/server/cabin/flightInfo.js')
const { CabinStore } = await import('../src/server/cabin/store.js')
const { serverFileConfigSchema } = await import('../src/server/types.js')
const assistant = 'cabin-ai-flight-attendant'
await mkdir(join(root,'assistants/system'),{recursive:true})
await cp(`assistants/${assistant}`, join(root,'assistants/system',assistant), {recursive:true})
await mkdir(join(root,'skills/hub'),{recursive:true})
for (const skill of ['cabin-mode-switch','cabin-hardware-status-query','cabin-hardware-control']) {
  await cp(`skills/hub/${skill}`,join(root,'skills/hub',skill),{recursive:true})
}

let seat = '3B'
let llmCalls = 0, asrCalls = 0, unexpectedCalls = 0, turns = 0
const hardware = Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req) {
  const path = new URL(req.url).pathname
  if (path === '/seat') return Response.json({code:0,data:{aircraftNo:'B-SIM',seatNo:seat,flightId:'SIM',flight:{flightNo:'SIM',flightDate:'2026-12-03'},passenger:{passengerRef:seat,language:'zh-CN'},tabletAccessToken:'synthetic'}})
  if (path === '/asr') { asrCalls++; return Response.json({text:'离地多高',language:'zh'}) }
  if (path === '/v1/chat/completions') {
    llmCalls++
    const body = await req.json()
    assert.deepEqual(body.tools.map((tool: {function:{name:string}}) => tool.function.name), ['cabin_flight_info'])
    return Response.json({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:'sim',type:'function',function:{name:'cabin_flight_info',arguments:JSON.stringify({fields:['elapsedDistance']})}}]}}]})
  }
  unexpectedCalls++
  return new Response(null,{status:404})
}})
const ws = new WebSocketServer({host:'127.0.0.1',port:0})
await once(ws,'listening')
const origin = `http://127.0.0.1:${hardware.port}`
const settings = serverFileConfigSchema().parse({cabin:{enabled:true,dialogueMode:'assistant-short',assistantName:assistant,contextMode:'seat',conversationLanguageMode:'enabled',automationEnabled:false,healthReportEnabled:false,broadcastEnabled:false,conversationSeatAudioEnabled:false,logEnabled:false,controlBaseUrl:origin,broadcastApiBaseUrl:origin,passengerInfoUrl:origin+'/seat',asrUrl:origin+'/asr',llmBaseUrl:origin+'/v1',flightStateWsUrl:`ws://127.0.0.1:${(ws.address() as {port:number}).port}`,flightStateWsReconnectMinMs:100}}).cabin
const config = {rootDir:root,cabin:settings} as never
const db = new Database(join(root,'flight.db'))
const store = new CabinStore(db as never)
let now = Date.now()
const flight = new FlightInfo(store, settings, () => now)
const feed = new CabinFlightAutomation(config,store,undefined,undefined,flight)
const api = createCabinApi({config, runtime:{store:{db}} as never, flightInfo:flight})
const server = http.createServer(async (req,res) => { if (!await api.handle(req,res,req.url!)) res.end() })
server.listen(0,'127.0.0.1')
await once(server,'listening')
const chat = `http://127.0.0.1:${(server.address() as {port:number}).port}`

async function ask(text: string, expected: string, voice = false) {
  const start = performance.now()
  const headers = new Headers({'x-cabin-aircraft-no':'B-SIM','x-cabin-seat-no':seat})
  let body: string | FormData
  if (voice) {
    body = new FormData()
    body.set('audio',new Blob(['fixture'],{type:'audio/wav'}),'sim.wav')
    body.set('language','zh')
  } else {
    headers.set('content-type','application/json')
    body = JSON.stringify({content:text,language:'zh'})
  }
  const response = await fetch(`${chat}/v1/${voice ? 'voice' : 'ai'}-chat/send`,{method:'POST',headers,body,signal:AbortSignal.timeout(5000)})
  const stream = await response.text()
  const done = /event: done\s+data: ([^\n]+)/.exec(stream)
  assert.ok(done,stream)
  assert.equal(JSON.parse(done[1]!).reply_text,expected,text)
  turns++
  console.log(JSON.stringify({turn:turns,seat,source:voice?'voice':'text',text,reply:expected,done_ms:Math.round(performance.now()-start)}))
}

let peer: WebSocket
async function send(content: unknown) {
  const received = once(peer,'pong')
  peer.send(JSON.stringify({type:'flight_data',content:JSON.stringify(content)}))
  peer.ping()
  await received
  await new Promise<void>(resolve => setImmediate(resolve))
}
const position = (suffix: number, lon: number, lat: number, alt: number) => ({msgType:'flight_data',flightId:2,target:'external_hw',payload:{mavpackettype:'CE25_INS_POSITION',id:1002,lon,lat,alt},timestamp:1796120308905+suffix,seq:`push-2-${suffix}`})
try {
  const prewarm = await api.prepareShortDialogue()
  await prewarm?.()
  const ready = once(ws,'connection')
  feed.start()
  ;[peer] = await ready
  await ask('我们飞到哪里了？','暂时还没有收到飞机的位置信息。')
  await ask('还有多久到？','暂时还没有收到预计剩余飞行时间信息。')
  await ask('现在几点？','暂时还没有收到时间信息。')
  settings.flightLocationOverride = ' 测试地点 '
  await ask('我们飞到哪里了？','现在位于测试地点上空。')
  settings.flightLocationOverride = ' '
  const guide = {mavpackettype:'CE25_AUTO_GUIDE_DATA',id:1021,afcs_status_data:[1,1,0,0,0,0,1,7,1],alt_above_home:599.7}
  await send(guide)
  await send(position(105,117.9833258,37.5266904,608.97))
  await ask('现在飞多高？还有多久到？','当前飞行高度约609米，暂时还没有收到预计剩余飞行时间信息。')
  await send({msgType:'flight_data',payload:{mavpackettype:'CE25_INS_ATTITUDE',id:1003},seq:'push-2-000106'})
  await send({remaining_flight_time:'00:09:34',remaining_distance_km:37.44,elapsed_flight_time:'00:05:49',weather:'sunny',time:'2026-06-22 08:36:11',match_distance_m:26.64721356421633,cumulative_distance_km:22.304})
  await send(guide)
  const last = position(107,117.9833257,37.5271573,609.07)
  await send(last)
  await send(last)
  await send(position(105,0,0,12345))
  assert.equal(flight.metrics.olderPositions,2)
  await ask('我们飞到哪里了？','现在位于山东省滨州市上空。')
  await ask('现在的经纬度是多少？','北纬37.5272度，东经117.9833度。')
  await ask('离地多高','当前飞行高度约609米。',true)
  await ask('现在飞多高？还有多久到？还有多远？','当前飞行高度约609米，预计还有9分34秒，剩余约37.4公里。')
  await ask('那距离呢？','剩余约37.4公里。')
  seat = '3A'
  await ask('那距离呢？','您想问剩余航程，还是已经飞过的距离？')
  await ask('已经飞了多久？','已经飞行5分49秒。')
  await ask('那距离呢？','已飞行约22.3公里。')
  await ask('外面天气怎么样？现在几点？','天气晴朗，现在是2026年6月22日8时36分11秒。')
  await ask('咱们这一路走了多少了','已飞行约22.3公里。')
  await send({remaining_distance_km:0,elapsed_flight_time:'00:00:00',time:'2026-02-30 08:36:11',weather:null})
  await ask('还有多远？已经飞了多久？','剩余约0公里，已经飞行0秒。')
  await ask('现在几点？','现在是2026年6月22日8时36分11秒。')
  await send(position(108,118.79,37.50,700))
  await ask('飞到哪里了？','现在位于山东省东营市上空。')
  settings.flightLocationOverride = '固定地名'
  await send(position(109,0,0,0))
  await ask('飞到哪里了？','现在位于固定地名上空。')
  await ask('海拔多少？','当前飞行高度约0米。')
  settings.flightLocationOverride = ''
  await ask('飞到哪里了？','现在位于北纬0.0000度，东经0.0000度。')
  now += 7 * 24 * 60 * 60 * 1000
  await ask('现在飞多高？还有多久到？','当前飞行高度约0米，预计还有9分34秒。')
  await send({weather:'rainy'})
  await ask('外面天气怎么样？现在几点？','天气有雨，现在是2026年6月22日8时36分11秒。')
  const reconnected = once(ws,'connection')
  peer.close()
  ;[peer] = await reconnected
  await ask('飞到哪里了？','现在位于北纬0.0000度，东经0.0000度。')
  await send(position(1,117.9833257,37.5271573,612))
  await ask('当前高度多少？','当前飞行高度约612米。')
  feed.stop()
  const persisted = new Database(join(root,'flight.db'))
  try {
    const restored = new FlightInfo(new CabinStore(persisted as never),settings)
    assert.equal(restored.reply(['location','altitude','time']), '现在位于山东省滨州市上空，当前飞行高度约612米，现在是2026年6月22日8时36分11秒。')
    restored.close()
  } finally { persisted.close() }
  assert.equal(llmCalls,1)
  assert.equal(asrCalls,1)
  assert.equal(unexpectedCalls,0)
  console.log(JSON.stringify({turns,llmCalls,asrCalls,unexpectedCalls,persistence:'passed',metrics:flight.metrics}))
} finally {
  feed.stop(); ws.close(); server.closeAllConnections(); server.close(); hardware.stop(true); db.close()
  await rm(root,{recursive:true,force:true})
}
