import { lazy, Suspense } from 'react'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom'
import { Loading, RequireSession, Shell } from './components/ui'
import LoginPage from './portal/LoginPage'
import DevicePage from './portal/DevicePage'
import OverviewPage from './portal/OverviewPage'

const RechargePage = lazy(() => import('./portal/RechargePage'))
const UsagePage = lazy(() => import('./portal/UsagePage'))
const ConsoleLogin = lazy(() => import('./console/ConsoleLogin'))
const CustomersPage = lazy(() => import('./console/CustomersPage'))
const InvitationsPage = lazy(() => import('./console/InvitationsPage'))
const BillingPage = lazy(() => import('./console/BillingPage'))
const SettingsPage = lazy(() => import('./console/SettingsPage'))
const AuditPage = lazy(() => import('./console/AuditPage'))

const PORTAL_LINKS = [
  { to: '/', label: '概览', end: true },
  { to: '/usage', label: '用量' },
  { to: '/recharge', label: '充值' },
]
const CONSOLE_LINKS = [
  { to: '/console', label: '客户', end: true },
  { to: '/console/invitations', label: '邀请码' },
  { to: '/console/billing', label: '充值与额度' },
  { to: '/console/settings', label: '系统配置' },
  { to: '/console/audit', label: '操作日志' },
]

export default function App() {
  return (
    <BrowserRouter>
      <Suspense fallback={<Loading />}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/device" element={<DevicePage />} />
          <Route element={<RequireSession realm="portal" />}>
            <Route element={<Shell realm="portal" links={PORTAL_LINKS} />}>
              <Route index element={<OverviewPage />} />
              <Route path="/usage" element={<UsagePage />} />
              <Route path="/recharge" element={<RechargePage />} />
            </Route>
          </Route>
          <Route path="/console/login" element={<ConsoleLogin />} />
          <Route element={<RequireSession realm="console" />}>
            <Route path="/console" element={<Shell realm="console" links={CONSOLE_LINKS} />}>
              <Route index element={<CustomersPage />} />
              <Route path="invitations" element={<InvitationsPage />} />
              <Route path="billing" element={<BillingPage />} />
              <Route path="settings" element={<SettingsPage />} />
              <Route path="audit" element={<AuditPage />} />
            </Route>
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </BrowserRouter>
  )
}
