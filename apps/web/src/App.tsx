import { AuthScreen } from './features/identity/AuthScreen';
import { ProfilePage } from './features/identity/ProfilePage';
import { Navigate, Route, Routes } from 'react-router-dom';
import { AppShell } from './components/AppShell';
import { BrandMark } from './components/Icons';
import { PlainPage } from './features/PlainPage';
import { RoutePage } from './features/RoutePage';
import { PublicDeletionPage } from './features/account/PublicDeletionPage';
import { AccountDeletedPage } from './features/account/DeleteAccountSection';
import { APP_ROUTES, DEFAULT_ROUTE_PATH, PLAIN_ROUTES } from './shell/routes';

export function App() {
  return (
    <Routes>
      <Route path="/" element={<Navigate to={DEFAULT_ROUTE_PATH} replace />} />
      {PLAIN_ROUTES.map((r) => (
        <Route key={r.id} path={r.path} element={r.id === 'onboarding' ? <main id="main" className="sh-plain"><div className="sh-brand sh-brand--c"><BrandMark /><strong>Plan Pal</strong></div><ProfilePage onboarding /></main> : <AuthScreen />} />
      ))}
      <Route path='/auth/recovery' element={<AuthScreen />} />
      {/* DC-040: public deletion path, outside the signed-in shell. */}
      <Route path='/delete-account' element={<PublicDeletionPage mode='request' />} />
      <Route path='/delete-account/confirm' element={<PublicDeletionPage mode='confirm' />} />
      <Route path='/delete-account/receipt' element={<PublicDeletionPage mode='receipt' />} />
      <Route path='/account-deleted' element={<AccountDeletedPage />} />
      <Route element={<AppShell />}>
        {APP_ROUTES.map((r) => (
          <Route key={r.id} path={r.path} element={<RoutePage route={r} />} />
        ))}
      </Route>
      <Route path="*" element={<PlainPage kind="not-found" />} />
    </Routes>
  );
}
