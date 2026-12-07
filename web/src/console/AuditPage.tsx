import { api, formatDate } from '../api'
import { Card, Empty, Loading, Notice, useLoad } from '../components/ui'

interface AuditItem { id: number; action: string; path?: string; actor_phone?: string; actor_nickname?: string; target?: string; created_at: string | number; [key: string]: unknown }

const ACTIONS: Record<string, string> = {
  USER_APPROVE: '审批通过', USER_REJECT: '审批拒绝', USER_DELETE: '删除用户', USER_DISABLE: '冻结', USER_ENABLE: '解冻',
}

export default function AuditPage() {
  const logs = useLoad(() => api<{ items: AuditItem[]; total: number }>('/api/v1/admin/logs?page=1&page_size=100', { realm: 'console' }))
  if (logs.loading && !logs.data) return <Loading />
  if (!logs.data) return <Notice tone="error">{logs.error}</Notice>
  return (
    <div className="page">
      <div className="page-header"><h1>操作日志</h1><p className="muted">运营管理员在后台的操作记录。</p></div>
      <Card title={`最近 ${logs.data.items.length} 条`}>
        {!logs.data.items.length ? <Empty>暂无记录</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>时间</th><th>操作</th><th>操作人</th><th>详情</th></tr></thead>
            <tbody>{logs.data.items.map(item => (
              <tr key={item.id}>
                <td>{formatDate(item.created_at)}</td>
                <td>{ACTIONS[item.action] ?? item.action}</td>
                <td>{item.actor_nickname ?? ''} <span className="muted small">{item.actor_phone ?? ''}</span></td>
                <td className="muted small">{item.path ?? ''}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Card>
    </div>
  )
}
