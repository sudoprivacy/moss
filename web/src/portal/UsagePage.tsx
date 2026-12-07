import { api, formatDate } from '../api'
import { Card, Empty, Loading, Notice, Stat, useLoad } from '../components/ui'

interface Dashboard {
  points: { total: number; used: number; remaining: number }
  usage_today: { tokens: number; cost_points: number; requests: number }
  ledger?: { list: Array<{ id: string; timestamp: string; model: string | null; prompt_tokens: number; completion_tokens: number; amount: number }>; total: number }
}

export default function UsagePage() {
  const dashboard = useLoad(() => api<Dashboard>('/api/v1/user/dashboard'))
  if (dashboard.loading && !dashboard.data) return <Loading />
  if (!dashboard.data) return <Notice tone="error">{dashboard.error}</Notice>
  const { usage_today: today, ledger } = dashboard.data
  return (
    <div className="page">
      <div className="page-header">
        <h1>用量</h1>
        <p className="muted">来自 SudoRouter 的调用记录，最近 30 天。金额单位为积分（1000 积分 = 1 美元）。</p>
      </div>
      <div className="stats">
        <Stat label="今日调用" value={today.requests.toLocaleString()} hint="次" />
        <Stat label="今日 Token" value={today.tokens.toLocaleString()} />
        <Stat label="今日消耗" value={today.cost_points.toLocaleString()} hint="积分" />
      </div>
      <Card title="调用明细">
        {!ledger?.list?.length ? <Empty>暂无调用记录</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>时间</th><th>模型</th><th>输入</th><th>输出</th><th>积分</th></tr></thead>
            <tbody>{ledger.list.map(row => (
              <tr key={row.id + row.timestamp}>
                <td>{formatDate(row.timestamp)}</td><td><code>{row.model ?? '—'}</code></td>
                <td>{row.prompt_tokens.toLocaleString()}</td><td>{row.completion_tokens.toLocaleString()}</td>
                <td>{Math.abs(row.amount).toLocaleString(undefined, { maximumFractionDigits: 3 })}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Card>
    </div>
  )
}
