import { describe, expect, it } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { loadFlightGeography } from '../flightGeography.js'
import { FlightInfo } from '../flightInfo.js'
import { flightRequest, resolveFlightFollowup } from '../flightDialogue.js'

describe('flight info geography', () => {
  it('matches the sample, airport and adjacent city from the bundled boundaries', () => {
    const locate = loadFlightGeography()
    expect(locate([117.9833257,37.5271573])).toBe('山东省滨州市')
    expect(locate([118.788,37.507])).toBe('山东省东营市')
    expect(locate([0,0])).toBeUndefined()
  })
  it('handles shared edges, holes, disjoint polygons and checksum failures', () => {
    const directory = mkdtempSync(join(tmpdir(),'flight-geo-'))
    const square = (left:number, bottom:number, size:number) => [[left,bottom],[left+size,bottom],[left+size,bottom+size],[left,bottom+size],[left,bottom]]
    const boundary = JSON.stringify({features:[
      {properties:{city:'甲市'},geometry:{type:'MultiPolygon', coordinates:[[square(0,0,2),square(.5,.5,1)],[square(6,6,1)]]}},
      {properties:{city:'乙市'},geometry:{type:'Polygon', coordinates:[square(2,0,2)]}},
    ]})
    try {
      writeFileSync(join(directory,'cities.geojson'),boundary)
      writeFileSync(join(directory,'manifest.json'),JSON.stringify({sha256:createHash('sha256').update(boundary).digest('hex')}))
      const locate = loadFlightGeography(directory)
      expect(locate([2,1])).toBe('甲市和乙市交界附近')
      expect(locate([1,1])).toBeUndefined()
      expect(locate([6.5,6.5])).toBe('甲市')
      writeFileSync(join(directory,'cities.geojson'),boundary+' ')
      expect(() => loadFlightGeography(directory)).toThrow('checksum')
    } finally { rmSync(directory,{recursive:true,force:true}) }
  })
})

describe('flight info dialogue', () => {
  for (const utterance of ['海拔多少','离地高度','当前高度','飞行高度']) {
    it(`reads alt for ${utterance}`, () => expect(flightRequest(utterance)).toEqual(['altitude']))
  }
  it('preserves seat and equipment routing', () => {
    for (const text of ['我的座位在哪里','把座椅调高','关闭阅读灯','取消餐食订单']) expect(flightRequest(text)).toEqual([])
  })
  it('resolves a follow-up only for a clear remaining/elapsed direction', () => {
    expect(resolveFlightFollowup('那距离呢',['remainingTime'])).toBe('remainingDistance')
    expect(resolveFlightFollowup('时间呢',['elapsedDistance'])).toBe('elapsedTime')
    expect(resolveFlightFollowup('那距离呢',['remainingTime','elapsedTime'])).toBeUndefined()
  })
  it('keeps the last valid value of each field across partial updates and reconnects', () => {
    let now = 0
    let saved: unknown
    const store = {readFlightSnapshot:() => undefined, saveFlightSnapshot:(value:unknown) => {saved = value}}
    const flight = new FlightInfo(store as never,{} as never,() => now)
    try {
      flight.ingest({payload:{mavpackettype:'CE25_INS_POSITION',lat:-10,lon:-20,alt:-5}})
      now += 7 * 24 * 60 * 60 * 1000
      flight.resetConnection()
      expect(flight.reply(['altitude','time'])).toBe('当前飞行高度约-5米，暂时还没有收到时间信息。')
      flight.ingest({payload:{mavpackettype:'CE25_INS_POSITION',lat:99,lon:2,alt:0}})
      expect(flight.reply(['coordinates','altitude'])).toBe('南纬10.0000度，西经20.0000度，当前飞行高度约0米。')
      flight.ingest({weather:'unsupported',remaining_flight_time:'00:00:00', time:'2024-02-29 00:01:02'})
      expect(flight.reply(['weather','remainingTime','time'])).toBe('暂时无法确认天气情况，预计还有0秒，现在是2024年2月29日0时1分2秒。')
      flight.ingest({weather:null, remaining_flight_time:'00:63:00',time:'2023-02-29 00:00:00'})
      expect(flight.metrics.invalidFields).toBe(3)
    } finally { flight.close() }
    expect(saved).toMatchObject({altitude:{value:0},coordinates:{value:[-20,-10]}})
  })
})
