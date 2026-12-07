import { useState, type FormEvent } from 'react'
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom'
import { rawPost, storeLogin } from '../api'
import { AuthFrame, Button, Field, Notice, useSession } from '../components/ui'

export default function ConsoleLogin() {
  const session = useSession('console')
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const next = params.get('next')?.startsWith('/console') ? params.get('next')! : '/console'
  const [phone, setPhone] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  if (session) return <Navigate to={next} replace />

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setError(null)
    setBusy(true)
    try {
      const result = await rawPost('/api/v1/admin/login', { phone, password }, 'console')
      if (!result.body.success) return setError(String(result.body.msg ?? '登录失败'))
      const data = result.body.data as { token: string; access_token: string; refresh_token: string; expires_in: number; user: { phone: string; nickname: string | null; role: string } }
      if (data.user.role !== 'SUPER_ADMIN') return setError('该账号不是运营管理员')
      storeLogin('console', data)
      navigate(next, { replace: true })
    } finally {
      setBusy(false)
    }
  }

  return (
    <AuthFrame title="运营后台登录" suffix="运营后台">
      {error ? <Notice tone="error">{error}</Notice> : null}
      <form className="form" onSubmit={submit}>
        <Field label="手机号"><input value={phone} onChange={event => setPhone(event.target.value.trim())} autoComplete="username" autoFocus /></Field>
        <Field label="密码"><input type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" /></Field>
        <Button type="submit" busy={busy}>登录</Button>
      </form>
    </AuthFrame>
  )
}
