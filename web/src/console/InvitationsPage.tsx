import { useState, type FormEvent } from 'react'
import { api, formatDate } from '../api'
import { Badge, Button, Card, CopyButton, Empty, Field, Loading, Modal, Notice, useLoad } from '../components/ui'

interface Group { id: number; name: string; code: string; userCount: number }
interface Invitation { id: number; code: string; enterprise_id: number; enterprise_name: string; initial_quota_usd: number | null; status: number; used_by_phone: string | null; used_by_nickname: string | null; created_at: number; used_at: number | null }

export default function InvitationsPage() {
  const groups = useLoad(() => api<Group[]>('/api/v1/admin/enterprises', { realm: 'console' }))
  const [group, setGroup] = useState<string>('')
  const [status, setStatus] = useState<string>('0')
  const invitations = useLoad(() => api<{ items: Invitation[]; total: number }>(
    `/api/v1/admin/invitation-codes?page=1&page_size=100${group ? `&enterprise_id=${group}` : ''}${status ? `&status=${status}` : ''}`, { realm: 'console' }), [group, status])
  const [creatingGroup, setCreatingGroup] = useState(false)
  const [creatingCodes, setCreatingCodes] = useState(false)
  const [created, setCreated] = useState<string[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  // The oldest organization is the platform (operators); customer groups are the rest.
  const platformId = Math.min(...(groups.data ?? []).map(item => item.id))
  const customerGroups = (groups.data ?? []).filter(item => item.id !== platformId)

  const remove = async (invitation: Invitation) => {
    setError(null)
    try {
      await api(`/api/v1/admin/invitation-codes/${invitation.id}`, { method: 'DELETE', realm: 'console' })
      invitations.reload()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    }
  }

  return (
    <div className="page">
      <div className="page-header">
        <h1>邀请码</h1>
        <p className="muted">注册必须使用邀请码，每个邀请码只能用一次。客户组用于区分渠道或批次；新客户的启动额度由 SudoRouter 侧发放。</p>
      </div>
      <Card title="客户组" actions={<Button variant="secondary" onClick={() => setCreatingGroup(true)}>新建客户组</Button>}>
        {groups.loading && !groups.data ? <Loading /> : !customerGroups.length ? <Empty>还没有客户组</Empty> : (
          <div className="chips">{customerGroups.map(item => (
            <button key={item.id} className={`chip${String(item.id) === group ? ' active' : ''}`} onClick={() => setGroup(String(item.id) === group ? '' : String(item.id))}>
              {item.name}<span className="muted small"> · {item.userCount} 人</span>
            </button>
          ))}</div>
        )}
      </Card>
      <Card title="邀请码" actions={<>
        <select value={status} onChange={event => setStatus(event.target.value)} aria-label="状态">
          <option value="">全部</option><option value="0">未使用</option><option value="1">已使用</option>
        </select>
        <Button onClick={() => setCreatingCodes(true)} disabled={!customerGroups.length}>生成邀请码</Button>
      </>}>
        {error ? <Notice tone="error">{error}</Notice> : null}
        {invitations.loading && !invitations.data ? <Loading /> : !invitations.data?.items.length ? <Empty>没有邀请码</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>邀请码</th><th>客户组</th><th>状态</th><th>使用人</th><th>创建时间</th><th /></tr></thead>
            <tbody>{invitations.data.items.map(item => (
              <tr key={item.id}>
                <td><code>{item.code}</code></td>
                <td>{item.enterprise_name}</td>
                <td>{item.status === 1 ? <Badge tone="neutral">已使用</Badge> : <Badge tone="good">未使用</Badge>}</td>
                <td>{item.used_by_phone ? <>{item.used_by_nickname ?? ''} <span className="muted small">{item.used_by_phone}</span></> : '—'}</td>
                <td>{formatDate(item.created_at)}</td>
                <td className="actions">{item.status === 1 ? null : <>
                  <CopyButton value={item.code} />
                  <Button variant="ghost" className="text-danger" onClick={() => remove(item)}>作废</Button>
                </>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Card>
      {creatingGroup ? <GroupDialog onClose={() => setCreatingGroup(false)} onDone={() => { setCreatingGroup(false); groups.reload() }} /> : null}
      {creatingCodes ? <CodesDialog groups={customerGroups} initial={group} onClose={() => setCreatingCodes(false)} onDone={codes => { setCreatingCodes(false); setCreated(codes); invitations.reload() }} /> : null}
      {created ? (
        <Modal title={`已生成 ${created.length} 个邀请码`} onClose={() => setCreated(null)} footer={<><CopyButton label="全部复制" value={created.join('\n')} /><Button onClick={() => setCreated(null)}>完成</Button></>}>
          <pre className="code">{created.join('\n')}</pre>
        </Modal>
      ) : null}
    </div>
  )
}

function GroupDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState('')
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!name.trim() || !/^[A-Za-z0-9_-]{2,32}$/.test(code)) return setError('请填写名称，标识只能包含字母、数字、- 和 _（2–32 位）')
    setBusy(true)
    setError(null)
    try {
      await api('/api/v1/admin/enterprises', { method: 'POST', body: { name: name.trim(), code }, realm: 'console', idempotent: true })
      onDone()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title="新建客户组" onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <Field label="名称" hint="例如：2026 年 12 月试用、某渠道"><input value={name} onChange={event => setName(event.target.value)} autoFocus /></Field>
        <Field label="标识"><input value={code} onChange={event => setCode(event.target.value.trim())} placeholder="trial-202612" /></Field>
        {error ? <Notice tone="error">{error}</Notice> : null}
        <div className="row end"><Button type="button" variant="secondary" onClick={onClose}>取消</Button><Button type="submit" busy={busy}>创建</Button></div>
      </form>
    </Modal>
  )
}

function CodesDialog({ groups, initial, onClose, onDone }: { groups: Group[]; initial: string; onClose: () => void; onDone: (codes: string[]) => void }) {
  const [group, setGroup] = useState(initial || String(groups[0]?.id ?? ''))
  const [count, setCount] = useState('10')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const value = Number(count)
    if (!Number.isInteger(value) || value < 1 || value > 100) return setError('数量需在 1–100 之间')
    setBusy(true)
    setError(null)
    try {
      const result = await api<{ codes: string[] }>('/api/v1/admin/invitation-codes', { method: 'POST', body: { enterprise_id: Number(group), count: value }, realm: 'console' })
      onDone(result.codes)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title="生成邀请码" onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <Field label="客户组"><select value={group} onChange={event => setGroup(event.target.value)}>{groups.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
        <Field label="数量"><input inputMode="numeric" value={count} onChange={event => setCount(event.target.value.replace(/\D/g, ''))} /></Field>
        {error ? <Notice tone="error">{error}</Notice> : null}
        <div className="row end"><Button type="button" variant="secondary" onClick={onClose}>取消</Button><Button type="submit" busy={busy}>生成</Button></div>
      </form>
    </Modal>
  )
}
