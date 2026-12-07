import { useMemo, useState, type FormEvent } from 'react'
import { api, formatDate, formatUsd } from '../api'
import { Badge, Button, Card, Empty, Field, Loading, Modal, Notice, Stat, useLoad } from '../components/ui'

export interface Customer {
  id: number
  phone: string
  nickname: string | null
  enterprise_id: number
  enterprise_name: string
  role: 'SUPER_ADMIN' | 'ENTERPRISE_ADMIN' | 'USER'
  status: 0 | 1 | 2
  invitation_code: string | null
  balance_usd: number | null
  used_usd: number | null
  balance_synced_at: number | null
  created_at: number
}

const STATUS: Record<number, { label: string; tone: 'good' | 'warn' | 'bad' }> = {
  0: { label: '开通中', tone: 'warn' }, 1: { label: '正常', tone: 'good' }, 2: { label: '已冻结', tone: 'bad' },
}

export default function CustomersPage() {
  const users = useLoad(() => api<Customer[]>('/api/v1/admin/users', { realm: 'console' }))
  const stats = useLoad(() => api<{ enterprises: number; users: number }>('/api/v1/admin/stats', { realm: 'console' }))
  const [keyword, setKeyword] = useState('')
  const [adjusting, setAdjusting] = useState<Customer | null>(null)
  const [confirm, setConfirm] = useState<{ user: Customer; action: 'disable' | 'enable' } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<number | null>(null)

  const allCustomers = useMemo(() => (users.data ?? []).filter(user => user.role !== 'SUPER_ADMIN'), [users.data])
  const customers = useMemo(() => allCustomers
    .filter(user => !keyword || user.phone.includes(keyword) || (user.nickname ?? '').includes(keyword) || user.enterprise_name.includes(keyword)), [allCustomers, keyword])

  const run = async (user: Customer, task: () => Promise<unknown>) => {
    setBusy(user.id)
    setError(null)
    try {
      await task()
      users.reload()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(null)
    }
  }
  const refresh = (user: Customer) => run(user, () => api(`/api/v1/admin/users/${user.id}/sync-quota`, { method: 'POST', realm: 'console' }))

  return (
    <div className="page">
      <div className="page-header">
        <h1>客户</h1>
        <p className="muted">余额为最近一次从 SudoRouter 读取的值，可逐个刷新。冻结会同时停用该客户的 SudoRouter 账户。</p>
      </div>
      <div className="stats">
        <Stat label="客户数" value={allCustomers.length.toLocaleString()} />
        <Stat label="客户组" value={stats.data ? Math.max(0, stats.data.enterprises - 1).toLocaleString() : '—'} />
      </div>
      <Card title="客户列表" actions={<input className="search" placeholder="搜索手机号、名称或客户组" value={keyword} onChange={event => setKeyword(event.target.value.trim())} />}>
        {error ? <Notice tone="error">{error}</Notice> : null}
        {users.loading && !users.data ? <Loading /> : !customers.length ? <Empty>没有匹配的客户</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>客户</th><th>客户组</th><th>余额</th><th>已用</th><th>状态</th><th>注册时间</th><th /></tr></thead>
            <tbody>{customers.map(user => (
              <tr key={user.id}>
                <td><div>{user.nickname ?? '—'}</div><div className="muted small">{user.phone}</div></td>
                <td>{user.enterprise_name}<div className="muted small">{user.invitation_code ?? ''}</div></td>
                <td>{formatUsd(user.balance_usd)}<div className="muted small">{user.balance_synced_at ? formatDate(user.balance_synced_at) : '未同步'}</div></td>
                <td>{formatUsd(user.used_usd)}</td>
                <td><Badge tone={STATUS[user.status]?.tone ?? 'warn'}>{STATUS[user.status]?.label ?? user.status}</Badge></td>
                <td>{formatDate(user.created_at)}</td>
                <td className="actions">
                  <Button variant="ghost" busy={busy === user.id} onClick={() => refresh(user)}>刷新余额</Button>
                  <Button variant="ghost" onClick={() => setAdjusting(user)}>调整额度</Button>
                  {user.status === 2
                    ? <Button variant="ghost" onClick={() => setConfirm({ user, action: 'enable' })}>解冻</Button>
                    : <Button variant="ghost" className="text-danger" onClick={() => setConfirm({ user, action: 'disable' })}>冻结</Button>}
                </td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Card>
      {adjusting ? <AdjustDialog user={adjusting} onClose={() => setAdjusting(null)} onDone={() => { setAdjusting(null); users.reload() }} /> : null}
      {confirm ? (
        <Modal title={confirm.action === 'disable' ? '冻结客户？' : '解冻客户？'} onClose={() => setConfirm(null)} footer={<>
          <Button variant="secondary" onClick={() => setConfirm(null)}>取消</Button>
          <Button variant={confirm.action === 'disable' ? 'danger' : 'primary'} busy={busy === confirm.user.id} onClick={() => {
            const { user, action } = confirm
            void run(user, () => api(`/api/v1/admin/users/${user.id}/manage`, { method: 'POST', body: { action }, realm: 'console' })).then(() => setConfirm(null))
          }}>确认</Button>
        </>}>
          <p>{confirm.user.nickname ?? confirm.user.phone}（{confirm.user.phone}）</p>
          <p className="muted">{confirm.action === 'disable'
            ? '客户将无法登录，其 SudoRouter Key 立即停止工作，已部署的 Mosswork 也无法调用模型。'
            : '恢复登录，并重新启用其 SudoRouter 账户和 Key。'}</p>
        </Modal>
      ) : null}
    </div>
  )
}

function AdjustDialog({ user, onClose, onDone }: { user: Customer; onClose: () => void; onDone: () => void }) {
  const [operation, setOperation] = useState<'add' | 'subtract'>('add')
  const [usd, setUsd] = useState('')
  const [reason, setReason] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const amount = Math.round(Number(usd) * 1000)
    if (!Number.isFinite(amount) || amount <= 0) return setError('请输入大于 0 的金额')
    if (!reason.trim()) return setError('请填写原因')
    setBusy(true)
    setError(null)
    try {
      await api(`/api/v1/admin/users/${user.id}/points`, { method: 'POST', body: { amount, operation, reason: reason.trim() }, realm: 'console', idempotent: true })
      onDone()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title={`调整额度 · ${user.nickname ?? user.phone}`} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <div className="segmented" role="radiogroup" aria-label="操作">
          <button type="button" className={operation === 'add' ? 'active' : ''} onClick={() => setOperation('add')}>增加</button>
          <button type="button" className={operation === 'subtract' ? 'active' : ''} onClick={() => setOperation('subtract')}>扣减</button>
        </div>
        <Field label="金额（美元）" hint="直接写入客户的 SudoRouter 余额，记入审计"><input inputMode="decimal" value={usd} onChange={event => setUsd(event.target.value)} autoFocus /></Field>
        <Field label="原因"><input value={reason} maxLength={200} onChange={event => setReason(event.target.value)} /></Field>
        {error ? <Notice tone="error">{error}</Notice> : null}
        <div className="row end"><Button type="button" variant="secondary" onClick={onClose}>取消</Button><Button type="submit" busy={busy}>确认</Button></div>
      </form>
    </Modal>
  )
}
