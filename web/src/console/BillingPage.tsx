import { useState } from 'react'
import { api, formatDate, formatUsd } from '../api'
import { Badge, Button, Card, Empty, Field, Loading, Modal, Notice, Stat, useLoad } from '../components/ui'

interface AdminOrder { id: number; order_no: string; user_phone: string; user_nickname: string | null; amount_usd: number; amount_cny: number; points: number; bonus_points: number; payment_method: string; status: number; status_text: string; created_at: string; callback_time: string | null }
interface Application { id: number; user_phone?: string; user_nickname?: string | null; requested_points: number; approved_points?: number | null; reason: string | null; status: string | number; status_text?: string; created_at: string | number; admin_comment?: string | null }

const TONE: Record<number, 'neutral' | 'good' | 'warn' | 'bad'> = { 0: 'neutral', 1: 'warn', 2: 'good', 3: 'bad', 4: 'neutral', 5: 'neutral' }

export default function BillingPage() {
  const [tab, setTab] = useState<'orders' | 'applications'>('orders')
  return (
    <div className="page">
      <div className="page-header">
        <h1>充值与额度</h1>
        <p className="muted">支付成功和审批通过的额度直接写入客户的 SudoRouter 余额。</p>
      </div>
      <div className="segmented" role="tablist">
        <button role="tab" aria-selected={tab === 'orders'} className={tab === 'orders' ? 'active' : ''} onClick={() => setTab('orders')}>充值订单</button>
        <button role="tab" aria-selected={tab === 'applications'} className={tab === 'applications' ? 'active' : ''} onClick={() => setTab('applications')}>额度申请</button>
      </div>
      {tab === 'orders' ? <Orders /> : <Applications />}
    </div>
  )
}

function Orders() {
  const orders = useLoad(() => api<{ list: AdminOrder[]; total: number }>('/api/v1/admin/recharge/orders?page=1&page_size=50', { realm: 'console' }))
  const stats = useLoad(() => api<Record<string, number>>('/api/v1/admin/recharge/stats', { realm: 'console' }))
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const sync = async (order: AdminOrder) => {
    setBusy(order.order_no)
    setError(null)
    try {
      await api(`/api/v1/admin/recharge/orders/${encodeURIComponent(order.order_no)}/sync`, { method: 'POST', realm: 'console', idempotent: true })
      orders.reload()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(null)
    }
  }
  return (
    <>
      {stats.data ? (
        <div className="stats">
          {'total_amount_usd' in stats.data ? <Stat label="累计到账" value={formatUsd(stats.data.total_amount_usd)} /> : null}
          {'success_count' in stats.data ? <Stat label="成功订单" value={String(stats.data.success_count)} /> : null}
          {'pending_count' in stats.data ? <Stat label="待支付" value={String(stats.data.pending_count)} /> : null}
        </div>
      ) : null}
      <Card title="订单">
        {error ? <Notice tone="error">{error}</Notice> : null}
        {orders.loading && !orders.data ? <Loading /> : !orders.data?.list.length ? <Empty>暂无订单</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>时间</th><th>客户</th><th>金额</th><th>积分（含赠送）</th><th>方式</th><th>状态</th><th /></tr></thead>
            <tbody>{orders.data.list.map(order => (
              <tr key={order.order_no}>
                <td>{formatDate(order.created_at)}<div className="muted small"><code>{order.order_no}</code></div></td>
                <td>{order.user_nickname ?? '—'}<div className="muted small">{order.user_phone}</div></td>
                <td>{formatUsd(order.amount_usd)}<div className="muted small">¥{order.amount_cny.toFixed(2)}</div></td>
                <td>{order.points.toLocaleString()}{order.bonus_points ? <span className="muted small"> （赠 {order.bonus_points}）</span> : null}</td>
                <td>{order.payment_method === 'WECHAT' ? '微信' : order.payment_method === 'ALIPAY' ? '支付宝' : order.payment_method}</td>
                <td><Badge tone={TONE[order.status] ?? 'neutral'}>{order.status_text}</Badge></td>
                <td className="actions">{order.status <= 1 ? <Button variant="ghost" busy={busy === order.order_no} onClick={() => sync(order)}>查单</Button> : null}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Card>
    </>
  )
}

function Applications() {
  const list = useLoad(() => api<{ list: Application[] }>('/api/v1/admin/credit-applications?page=1&page_size=50', { realm: 'console' }))
  const [reviewing, setReviewing] = useState<{ item: Application; approve: boolean } | null>(null)
  return (
    <Card title="额度申请">
      {list.loading && !list.data ? <Loading /> : !list.data?.list.length ? <Empty>暂无申请</Empty> : (
        <div className="table-wrap"><table>
          <thead><tr><th>时间</th><th>客户</th><th>申请积分</th><th>说明</th><th>状态</th><th /></tr></thead>
          <tbody>{list.data.list.map(item => {
            const pending = String(item.status) === '0' || String(item.status).toUpperCase() === 'PENDING'
            return (
              <tr key={item.id}>
                <td>{formatDate(item.created_at)}</td>
                <td>{item.user_nickname ?? '—'}<div className="muted small">{item.user_phone ?? ''}</div></td>
                <td>{item.requested_points.toLocaleString()}</td>
                <td>{item.reason ?? '—'}</td>
                <td>{item.status_text ?? String(item.status)}</td>
                <td className="actions">{pending ? <>
                  <Button variant="ghost" onClick={() => setReviewing({ item, approve: true })}>通过</Button>
                  <Button variant="ghost" className="text-danger" onClick={() => setReviewing({ item, approve: false })}>拒绝</Button>
                </> : null}</td>
              </tr>
            )
          })}</tbody>
        </table></div>
      )}
      {reviewing ? <ReviewDialog {...reviewing} onClose={() => setReviewing(null)} onDone={() => { setReviewing(null); list.reload() }} /> : null}
    </Card>
  )
}

function ReviewDialog({ item, approve, onClose, onDone }: { item: Application; approve: boolean; onClose: () => void; onDone: () => void }) {
  const [points, setPoints] = useState(String(item.requested_points))
  const [comment, setComment] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    setBusy(true)
    setError(null)
    try {
      await api(`/api/v1/admin/credit-applications/${item.id}/${approve ? 'approve' : 'reject'}`, {
        method: 'POST', realm: 'console', idempotent: true,
        body: approve ? { approved_points: Number(points), admin_comment: comment } : { admin_comment: comment },
      })
      onDone()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title={approve ? '通过申请' : '拒绝申请'} onClose={onClose} footer={<>
      <Button variant="secondary" onClick={onClose}>取消</Button>
      <Button variant={approve ? 'primary' : 'danger'} busy={busy} onClick={submit}>{approve ? '通过并发放' : '拒绝'}</Button>
    </>}>
      <div className="form">
        {approve ? <Field label="发放积分" hint="1000 积分 = 1 美元"><input inputMode="numeric" value={points} onChange={event => setPoints(event.target.value.replace(/\D/g, ''))} /></Field> : null}
        <Field label="备注"><input value={comment} maxLength={200} onChange={event => setComment(event.target.value)} /></Field>
        {error ? <Notice tone="error">{error}</Notice> : null}
      </div>
    </Modal>
  )
}
