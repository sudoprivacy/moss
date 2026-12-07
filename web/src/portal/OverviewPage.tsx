import { useState } from 'react'
import { Link } from 'react-router-dom'
import { api, formatUsd } from '../api'
import { Button, Card, CopyButton, Loading, Modal, Notice, Stat, useLoad } from '../components/ui'

interface AccountSummary {
  status: 'ready' | 'credential_pending'
  balance_usd: number
  used_usd: number
  balance_quota: number
  used_quota: number
  key_masked: string | null
  router_url: string
}

export default function OverviewPage() {
  const account = useLoad(() => api<AccountSummary>('/api/v1/account'))
  const config = useLoad(() => api<{ recharge_mode: string }>('/api/v1/system-config', { anonymous: true }))
  const [confirmReset, setConfirmReset] = useState(false)
  const [newKey, setNewKey] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (account.loading && !account.data) return <Loading />
  if (account.error && !account.data) return <Notice tone="error">{account.error}</Notice>
  const data = account.data!

  const resetKey = async () => {
    setBusy(true)
    setError(null)
    try {
      const result = await api<{ key: string; disabled: number }>('/api/v1/account/key/reset', { method: 'POST' })
      setNewKey(result.key)
      setConfirmReset(false)
      account.reload()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="page">
      <div className="page-header">
        <h1>账户概览</h1>
        <p className="muted">余额以 SudoRouter 实时数据为准，模型调用按用量从余额中扣除。</p>
      </div>

      {data.status !== 'ready'
        ? <Notice tone="warning">SudoRouter 账户正在开通，请稍后刷新。</Notice>
        : null}

      <div className="stats">
        <Stat label="可用余额" value={formatUsd(data.balance_usd)} hint={data.balance_usd < 0.5 ? <span className="text-warn">余额较低</span> : '美元'} />
        <Stat label="累计用量" value={formatUsd(data.used_usd)} hint="美元" />
        <Stat label="充值" value={config.data?.recharge_mode === 'disabled' ? '未开放' : <Link to="/recharge">去充值 →</Link>} />
      </div>

      <Card title="SudoRouter API Key" actions={data.key_masked ? <>
        <CopyButton label="复制 Key" value={async () => (await api<{ key: string }>('/api/v1/account/key')).key} />
        <Button variant="danger" onClick={() => setConfirmReset(true)}>重置 Key</Button>
      </> : null}>
        <dl className="kv">
          <dt>Key</dt><dd><code>{data.key_masked ?? '开通中'}</code></dd>
          <dt>接口地址</dt><dd><code>{data.router_url}</code> <CopyButton value={data.router_url} /></dd>
        </dl>
        <p className="muted small">兼容 OpenAI 接口。Key 只在你需要时显示，请勿分享给他人。部署助手（SudoCode）和 Mosswork 使用同一个 Key。</p>
        {error ? <Notice tone="error">{error}</Notice> : null}
      </Card>

      <Card title="部署 Sudo Enterprise">
        <p>在要操作的电脑上获取部署助手并启动，向导会在浏览器中请你确认登录，无需在终端输入验证码：</p>
        <pre className="code">{`git clone https://github.com/sudoprivacy/sudostack.git
cd sudostack/tools/deploy/hosted
./start.sh`}</pre>
      </Card>

      {confirmReset ? (
        <Modal title="重置 API Key？" onClose={() => setConfirmReset(false)} footer={<>
          <Button variant="secondary" onClick={() => setConfirmReset(false)}>取消</Button>
          <Button variant="danger" busy={busy} onClick={resetKey}>确认重置</Button>
        </>}>
          <p>将生成新的 Key，旧 Key 会立即失效。</p>
          <p className="muted">已部署的 Mosswork 和部署助手需要更新为新 Key，否则模型调用会失败。</p>
        </Modal>
      ) : null}

      {newKey ? (
        <Modal title="新的 API Key" onClose={() => setNewKey(null)} footer={<Button onClick={() => setNewKey(null)}>完成</Button>}>
          <p>旧 Key 已停用。请复制新 Key 并更新到使用它的地方：</p>
          <div className="input-row"><code className="secret">{newKey}</code><CopyButton value={newKey} /></div>
        </Modal>
      ) : null}
    </div>
  )
}
