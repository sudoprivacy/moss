import { useEffect, useState, type FormEvent } from 'react'
import QRCode from 'qrcode'
import { api, formatDate, formatUsd } from '../api'
import { Badge, Button, Card, Empty, Field, Loading, Modal, Notice, useLoad } from '../components/ui'

interface RechargePackage { amount: number; points: number; bonus: number; description: string; amount_cny: number }
interface Order { order_no: string; amount_usd: number; amount_cny: number; points: number; status: number; status_text: string; payment_method: string; created_at: string }
interface CreditApplication { id: number; requested_points: number; reason: string | null; status: string | number; status_text?: string; created_at: string | number; review_note?: string | null }

const ORDER_TONE: Record<number, 'neutral' | 'good' | 'warn' | 'bad'> = { 0: 'neutral', 1: 'warn', 2: 'good', 3: 'bad', 4: 'neutral', 5: 'neutral' }

export default function RechargePage() {
  const config = useLoad(() => api<{ recharge_mode: 'pay' | 'approve' | 'disabled'; credit_application: { min_points: number; max_points: number } }>('/api/v1/system-config', { anonymous: true }))
  if (config.loading && !config.data) return <Loading />
  if (!config.data) return <Notice tone="error">{config.error}</Notice>
  return (
    <div className="page">
      <div className="page-header">
        <h1>充值</h1>
        <p className="muted">1 美元 = 1000 积分。充值成功后立即计入 SudoRouter 余额。</p>
      </div>
      {config.data.recharge_mode === 'pay' ? <OnlinePayment /> : null}
      {config.data.recharge_mode === 'approve' ? <CreditApplications range={config.data.credit_application} /> : null}
      {config.data.recharge_mode === 'disabled' ? <Notice>在线充值暂未开放，请联系我们的客户经理充值。</Notice> : null}
    </div>
  )
}

function OnlinePayment() {
  const packages = useLoad(() => api<RechargePackage[]>('/api/v1/recharge/packages', { anonymous: true }))
  const orders = useLoad(() => api<{ list: Order[] }>('/api/v1/recharge/list?page=1&pageSize=20'))
  const [method, setMethod] = useState<'ALIPAY' | 'WECHAT'>('ALIPAY')
  const [selected, setSelected] = useState<number | null>(null)
  const [paying, setPaying] = useState<{ orderNo: string; qr: string; url: string; amount: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const start = async () => {
    if (selected == null) return
    setBusy(true)
    setError(null)
    try {
      const order = await api<{ order_no: string }>('/api/v1/recharge/create', { method: 'POST', body: { amount: selected, payment_method: method }, idempotent: true })
      const payment = await api<{ qr_code_url: string }>('/api/v1/recharge/pay', { method: 'POST', body: { order_no: order.order_no }, idempotent: true })
      setPaying({ orderNo: order.order_no, url: payment.qr_code_url, qr: await QRCode.toDataURL(payment.qr_code_url, { margin: 1, width: 220 }), amount: selected })
      orders.reload()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Card title="选择金额">
        {packages.loading && !packages.data ? <Loading /> : null}
        <div className="packages">
          {(packages.data ?? []).map(item => (
            <button key={item.amount} className={`package${selected === item.amount ? ' selected' : ''}`} onClick={() => setSelected(item.amount)}>
              <div className="package-amount">{formatUsd(item.amount, 0)}</div>
              <div className="package-cny">¥{item.amount_cny.toFixed(2)}</div>
              {item.bonus > 0 ? <div className="package-bonus">赠送 {formatUsd(item.bonus / 1000)}</div> : <div className="package-bonus muted">{item.description}</div>}
            </button>
          ))}
        </div>
        <div className="row">
          <div className="segmented" role="radiogroup" aria-label="支付方式">
            {(['ALIPAY', 'WECHAT'] as const).map(value => (
              <button key={value} role="radio" aria-checked={method === value} className={method === value ? 'active' : ''} onClick={() => setMethod(value)}>
                {value === 'ALIPAY' ? '支付宝' : '微信支付'}
              </button>
            ))}
          </div>
          <Button disabled={selected == null} busy={busy} onClick={start}>去支付</Button>
        </div>
        {error ? <Notice tone="error">{error}</Notice> : null}
      </Card>
      <OrderHistory orders={orders.data?.list} loading={orders.loading} />
      {paying ? <PaymentDialog payment={paying} onClose={() => { setPaying(null); orders.reload() }} /> : null}
    </>
  )
}

function PaymentDialog({ payment, onClose }: { payment: { orderNo: string; qr: string; url: string; amount: number }; onClose: () => void }) {
  const [status, setStatus] = useState<{ status: number; status_text: string } | null>(null)
  useEffect(() => {
    let active = true
    const poll = async () => {
      try {
        const order = await api<{ status: number; status_text: string }>(`/api/v1/recharge/query/${encodeURIComponent(payment.orderNo)}`)
        if (!active) return
        setStatus(order)
        if (order.status <= 1) timer = setTimeout(poll, 3000)
      } catch {
        if (active) timer = setTimeout(poll, 5000)
      }
    }
    let timer = setTimeout(poll, 2000)
    return () => { active = false; clearTimeout(timer) }
  }, [payment.orderNo])
  const done = status?.status === 2
  return (
    <Modal title={done ? '充值成功' : `支付 ${formatUsd(payment.amount, 0)}`} onClose={onClose} footer={<Button variant={done ? 'primary' : 'secondary'} onClick={onClose}>{done ? '完成' : '关闭'}</Button>}>
      {done ? <Notice tone="success">已到账，余额已更新。</Notice> : (
        <div className="pay-box">
          <img src={payment.qr} alt="支付二维码" width={220} height={220} />
          <p>请用手机扫码完成支付，支付后本页会自动刷新。</p>
          <p className="muted small">订单号 {payment.orderNo}</p>
          {status && status.status > 2 ? <Notice tone="error">{status.status_text}</Notice> : null}
        </div>
      )}
    </Modal>
  )
}

function OrderHistory({ orders, loading }: { orders?: Order[]; loading: boolean }) {
  return (
    <Card title="充值记录">
      {loading && !orders ? <Loading /> : !orders?.length ? <Empty>暂无充值记录</Empty> : (
        <div className="table-wrap"><table>
          <thead><tr><th>时间</th><th>金额</th><th>积分</th><th>方式</th><th>状态</th></tr></thead>
          <tbody>{orders.map(order => (
            <tr key={order.order_no}>
              <td>{formatDate(order.created_at)}</td>
              <td>{formatUsd(order.amount_usd)} <span className="muted small">¥{order.amount_cny.toFixed(2)}</span></td>
              <td>{order.points.toLocaleString()}</td>
              <td>{order.payment_method === 'WECHAT' ? '微信' : order.payment_method === 'ALIPAY' ? '支付宝' : order.payment_method}</td>
              <td><Badge tone={ORDER_TONE[order.status] ?? 'neutral'}>{order.status_text}</Badge></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </Card>
  )
}

function CreditApplications({ range }: { range: { min_points: number; max_points: number } }) {
  const list = useLoad(() => api<{ list: CreditApplication[] }>('/api/v1/credit-applications/?page=1&pageSize=20'))
  const [points, setPoints] = useState('')
  const [reason, setReason] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState(false)
  const [busy, setBusy] = useState(false)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setError(null)
    const value = Number(points)
    if (!Number.isInteger(value) || value < range.min_points || value > range.max_points) {
      return setError(`申请积分需在 ${range.min_points}–${range.max_points} 之间`)
    }
    setBusy(true)
    try {
      await api('/api/v1/credit-applications/', { method: 'POST', body: { requested_points: value, reason }, idempotent: true })
      setDone(true)
      setPoints('')
      setReason('')
      list.reload()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <Card title="申请额度">
        <form className="form narrow" onSubmit={submit}>
          <Field label="积分" hint={`1000 积分 = 1 美元，可申请 ${range.min_points}–${range.max_points}`}>
            <input inputMode="numeric" value={points} onChange={event => setPoints(event.target.value.replace(/\D/g, ''))} />
          </Field>
          <Field label="用途说明"><textarea rows={3} value={reason} maxLength={500} onChange={event => setReason(event.target.value)} /></Field>
          <Button type="submit" busy={busy}>提交申请</Button>
          {done ? <Notice tone="success">已提交，审核通过后自动到账。</Notice> : null}
          {error ? <Notice tone="error">{error}</Notice> : null}
        </form>
      </Card>
      <Card title="申请记录">
        {list.loading && !list.data ? <Loading /> : !list.data?.list?.length ? <Empty>暂无申请</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>时间</th><th>积分</th><th>说明</th><th>状态</th></tr></thead>
            <tbody>{list.data.list.map(item => (
              <tr key={item.id}><td>{formatDate(item.created_at)}</td><td>{item.requested_points}</td><td>{item.reason ?? '—'}</td><td>{item.status_text ?? String(item.status)}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </Card>
    </>
  )
}
