import { useState, type FormEvent } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { api, formatDate } from '../api'
import { AuthFrame, Button, Field, Notice, useSession } from '../components/ui'

interface DeviceRequest {
  user_code: string
  client_id: string
  status: 'pending' | 'approved' | 'denied' | 'consumed'
  requester_ip: string | null
  requester_host: string | null
  requester_agent: string | null
  created_at: number
  expires_at: number
}

const CLIENT_NAMES: Record<string, string> = { 'sudocode-bootstrap': 'SudoCode 部署助手', sudocode: 'SudoCode' }

/** RFC 8628 verification page: the signed-in customer confirms a terminal's login request. */
export default function DevicePage() {
  const session = useSession('portal')
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const [code, setCode] = useState(params.get('code') ?? '')
  const [request, setRequest] = useState<DeviceRequest | null>(null)
  const [result, setResult] = useState<'approved' | 'denied' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  if (!session) {
    const next = encodeURIComponent(`/device${code ? `?code=${encodeURIComponent(code)}` : ''}`)
    return (
      <AuthFrame title="授权设备登录" subtitle="终端里的部署助手正在请求登录你的 SudoCloud 账户。请先登录，再确认授权。">
        <Button onClick={() => navigate(`/login?next=${next}`)}>登录后继续</Button>
      </AuthFrame>
    )
  }

  const lookup = async (event?: FormEvent) => {
    event?.preventDefault()
    setError(null)
    setBusy(true)
    try {
      setRequest(await api<DeviceRequest>(`/api/v1/oauth/device/requests/${encodeURIComponent(code.trim())}`))
    } catch (failure) {
      setRequest(null)
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  const decide = async (approve: boolean) => {
    if (!request) return
    setBusy(true)
    setError(null)
    try {
      await api(`/api/v1/oauth/device/requests/${encodeURIComponent(request.user_code)}/${approve ? 'approve' : 'deny'}`, { method: 'POST' })
      setResult(approve ? 'approved' : 'denied')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  if (result) {
    return (
      <AuthFrame title={result === 'approved' ? '已授权' : '已拒绝'}>
        <Notice tone={result === 'approved' ? 'success' : 'info'}>
          {result === 'approved' ? '请回到终端，部署助手会自动继续。现在可以关闭此页面。' : '该设备不会获得你的账户访问权限。'}
        </Notice>
        <Button variant="secondary" onClick={() => navigate('/')}>返回控制台</Button>
      </AuthFrame>
    )
  }

  if (!request) {
    return (
      <AuthFrame title="授权设备登录" subtitle={<>当前账户 {session.phone}。输入终端上显示的授权码。</>}>
        {error ? <Notice tone="error">{error}</Notice> : null}
        <form className="form" onSubmit={lookup}>
          <Field label="授权码">
            <input className="code-input" value={code} onChange={event => setCode(event.target.value.toUpperCase())} placeholder="XXXX-XXXX" maxLength={9} autoFocus />
          </Field>
          <Button type="submit" busy={busy} disabled={code.replace(/[^A-Z]/gi, '').length !== 8}>下一步</Button>
        </form>
      </AuthFrame>
    )
  }

  return (
    <AuthFrame title="确认授权" subtitle="请确认这是你本人刚刚在终端发起的请求。">
      <dl className="kv">
        <dt>授权码</dt><dd><code className="code-display">{request.user_code}</code></dd>
        <dt>应用</dt><dd>{CLIENT_NAMES[request.client_id] ?? request.client_id}</dd>
        <dt>设备</dt><dd>{request.requester_host ?? '未提供'}</dd>
        <dt>来源 IP</dt><dd>{request.requester_ip ?? '未知'}</dd>
        <dt>发起时间</dt><dd>{formatDate(request.created_at)}</dd>
      </dl>
      <Notice tone="warning">授权后，该设备可读取你的 SudoRouter Key 并按用量扣费。如果不是你本人发起的，请点「拒绝」。</Notice>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {request.status !== 'pending' ? <Notice tone="error">该请求已处理，请在终端重新发起。</Notice> : (
        <div className="row">
          <Button variant="secondary" busy={busy} onClick={() => decide(false)}>拒绝</Button>
          <Button busy={busy} onClick={() => decide(true)}>授权</Button>
        </div>
      )}
    </AuthFrame>
  )
}
