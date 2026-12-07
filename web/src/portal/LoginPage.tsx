import { useEffect, useState, type FormEvent } from 'react'
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom'
import { rawPost, storeLogin } from '../api'
import { AuthFrame, Button, Field, Notice, useSession } from '../components/ui'

const PHONE = /^1\d{10}$/

export default function LoginPage() {
  const session = useSession('portal')
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const next = safeNext(params.get('next'))
  const [phone, setPhone] = useState('')
  const [code, setCode] = useState('')
  const [cooldown, setCooldown] = useState(0)
  const [registerToken, setRegisterToken] = useState<string | null>(null)
  const [nickname, setNickname] = useState('')
  const [invitation, setInvitation] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (cooldown <= 0) return
    const timer = setTimeout(() => setCooldown(value => value - 1), 1000)
    return () => clearTimeout(timer)
  }, [cooldown])

  if (session) return <Navigate to={next} replace />

  const sendCode = async () => {
    setError(null)
    if (!PHONE.test(phone)) return setError('请输入 11 位手机号')
    setBusy(true)
    try {
      const result = await rawPost('/api/v1/auth/send-code', { phone }, 'portal')
      if (!result.body.success) {
        setError(String(result.body.msg ?? '验证码发送失败'))
        if (typeof result.body.next_send_in === 'number') setCooldown(result.body.next_send_in)
        return
      }
      setCooldown(Number(result.body.next_send_in ?? 60))
      setInfo('验证码已发送')
    } finally {
      setBusy(false)
    }
  }

  const login = async (event: FormEvent) => {
    event.preventDefault()
    setError(null)
    if (!PHONE.test(phone)) return setError('请输入 11 位手机号')
    if (!/^\d{6}$/.test(code)) return setError('请输入 6 位验证码')
    setBusy(true)
    try {
      const result = await rawPost('/api/v1/auth/login', { phone, code }, 'portal')
      if (result.body.need_register) {
        setRegisterToken(String(result.body.register_token))
        setInfo('该手机号尚未注册。填写邀请码即可完成注册。')
        return
      }
      if (!result.body.success) return setError(String(result.body.msg ?? '登录失败'))
      storeLogin('portal', result.body.data as never)
      navigate(next, { replace: true })
    } finally {
      setBusy(false)
    }
  }

  const register = async (event: FormEvent) => {
    event.preventDefault()
    setError(null)
    if (!nickname.trim()) return setError('请填写名称')
    if (!invitation.trim()) return setError('请填写邀请码')
    setBusy(true)
    try {
      const result = await rawPost('/api/v1/auth/register', {
        register_token: registerToken, nickname: nickname.trim(), invitation_code: invitation.trim().toUpperCase(),
      }, 'portal')
      if (!result.body.success) return setError(String(result.body.msg ?? '注册失败'))
      storeLogin('portal', result.body.data as never)
      navigate(next, { replace: true })
    } finally {
      setBusy(false)
    }
  }

  if (registerToken) {
    return (
      <AuthFrame title="注册 SudoCloud" subtitle={<>手机号 {phone} · 注册需要邀请码</>}>
        {info ? <Notice>{info}</Notice> : null}
        {error ? <Notice tone="error">{error}</Notice> : null}
        <form onSubmit={register} className="form">
          <Field label="名称" hint="公司或个人名称，用于账单和后台展示">
            <input value={nickname} onChange={event => setNickname(event.target.value)} maxLength={40} autoFocus />
          </Field>
          <Field label="邀请码">
            <input value={invitation} onChange={event => setInvitation(event.target.value)} maxLength={32} autoCapitalize="characters" />
          </Field>
          <Button type="submit" busy={busy}>完成注册</Button>
          <button type="button" className="link-btn" onClick={() => { setRegisterToken(null); setInfo(null); setCode('') }}>返回登录</button>
        </form>
      </AuthFrame>
    )
  }

  return (
    <AuthFrame title="登录 SudoCloud" subtitle="使用手机号和短信验证码登录；新用户验证后用邀请码注册。">
      {info ? <Notice>{info}</Notice> : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      <form onSubmit={login} className="form">
        <Field label="手机号">
          <input inputMode="numeric" autoComplete="tel" value={phone} onChange={event => setPhone(event.target.value.replace(/\D/g, '').slice(0, 11))} autoFocus />
        </Field>
        <Field label="验证码">
          <div className="input-row">
            <input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={event => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))} />
            <Button type="button" variant="secondary" onClick={sendCode} disabled={cooldown > 0} busy={busy && !code}>
              {cooldown > 0 ? `${cooldown} 秒后重发` : '获取验证码'}
            </Button>
          </div>
        </Field>
        <Button type="submit" busy={busy && Boolean(code)}>登录</Button>
      </form>
    </AuthFrame>
  )
}

/** Only same-site paths may be used as a post-login destination. */
export function safeNext(value: string | null): string {
  return value && value.startsWith('/') && !value.startsWith('//') && !value.startsWith('/console') ? value : '/'
}
