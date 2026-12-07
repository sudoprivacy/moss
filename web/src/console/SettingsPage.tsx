import { useEffect, useState, type FormEvent } from 'react'
import { api } from '../api'
import { Button, Card, Field, Loading, Notice, useLoad } from '../components/ui'

interface AdminSettings {
  recharge_mode: 'pay' | 'approve' | 'disabled'
  credit_application: { min_points: number; max_points: number; allow_duplicate_pending: boolean }
  scode_auto_model: string
  payments_available: boolean
}

export default function SettingsPage() {
  const settings = useLoad(() => api<AdminSettings>('/api/v1/admin/system-config', { realm: 'console' }))
  const [form, setForm] = useState<AdminSettings | null>(null)
  const [message, setMessage] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => { if (settings.data) setForm(settings.data) }, [settings.data])
  if (!form) return settings.error ? <Notice tone="error">{settings.error}</Notice> : <Loading />

  const save = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setMessage(null)
    try {
      await api('/api/v1/admin/system-config', {
        method: 'PUT', realm: 'console',
        body: { recharge_mode: form.recharge_mode, credit_application: form.credit_application, scode_auto_model: form.scode_auto_model },
      })
      setMessage({ tone: 'success', text: '已保存' })
      settings.reload()
    } catch (failure) {
      setMessage({ tone: 'error', text: failure instanceof Error ? failure.message : String(failure) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="page">
      <div className="page-header">
        <h1>系统配置</h1>
        <p className="muted">注册方式固定为手机号 + 邀请码。SudoRouter、短信和富友支付的连接参数在服务端配置文件和环境变量中设置。</p>
      </div>
      <form onSubmit={save}>
        <Card title="充值">
          <div className="form narrow">
            <Field label="客户充值方式" hint={form.payments_available ? undefined : '在线支付未配置，只能选择额度申请或关闭'}>
              <select value={form.recharge_mode} onChange={event => setForm({ ...form, recharge_mode: event.target.value as AdminSettings['recharge_mode'] })}>
                <option value="pay" disabled={!form.payments_available}>在线支付（支付宝 / 微信）</option>
                <option value="approve">额度申请，运营审批</option>
                <option value="disabled">关闭</option>
              </select>
            </Field>
            <div className="row">
              <Field label="单次申请下限（积分）"><input inputMode="numeric" value={form.credit_application.min_points} onChange={event => setForm({ ...form, credit_application: { ...form.credit_application, min_points: Number(event.target.value.replace(/\D/g, '')) } })} /></Field>
              <Field label="单次申请上限（积分）"><input inputMode="numeric" value={form.credit_application.max_points} onChange={event => setForm({ ...form, credit_application: { ...form.credit_application, max_points: Number(event.target.value.replace(/\D/g, '')) } })} /></Field>
            </div>
          </div>
        </Card>
        <Card title="部署助手">
          <div className="form narrow">
            <Field label="默认模型" hint="SudoCode 部署助手和 Mosswork 的默认模型；留空则按服务端配置的优先顺序选择">
              <input value={form.scode_auto_model} placeholder="gpt-5.4" onChange={event => setForm({ ...form, scode_auto_model: event.target.value.trim() })} />
            </Field>
          </div>
        </Card>
        {message ? <Notice tone={message.tone}>{message.text}</Notice> : null}
        <Button type="submit" busy={busy}>保存</Button>
      </form>
    </div>
  )
}
