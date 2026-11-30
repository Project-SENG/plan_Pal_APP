import { Navigate, Route, Routes } from 'react-router-dom';
import { AppShell } from './components/AppShell';
import { PlainPage } from './features/PlainPage';
import { RoutePage } from './features/RoutePage';
import { APP_ROUTES, DEFAULT_ROUTE_PATH, PLAIN_ROUTES } from './shell/routes';

export function App() {
  return (
    <Routes>
      <Route path="/" element={<Navigate to={DEFAULT_ROUTE_PATH} replace />} />
      {PLAIN_ROUTES.map((r) => (
        <Route key={r.id} path={r.path} element={<PlainPage kind={r.id} />} />
      ))}
      <Route element={<AppShell />}>
        {APP_ROUTES.map((r) => (
          <Route key={r.id} path={r.path} element={<RoutePage route={r} />} />
        ))}
      </Route>
      <Route path="*" element={<PlainPage kind="not-found" />} />
    </Routes>
  );
}
