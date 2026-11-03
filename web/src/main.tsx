import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { Layout } from './components/Layout';
import { AuthProvider, useAuth } from './lib/auth';
import { Dashboard } from './pages/Dashboard';
import { Invoices } from './pages/Invoices';
import { Login } from './pages/Login';
import { MatterDetail } from './pages/MatterDetail';
import { Matters } from './pages/Matters';
import { Payments } from './pages/Payments';
import { Reconciliation, DiscrepancyDetail } from './pages/Reconciliation';
import { Reports } from './pages/Reports';
import { Retainers } from './pages/Retainers';
import { ReviewQueue } from './pages/ReviewQueue';
import { Settings } from './pages/Settings';
import { Loading } from './components/ui';
import './styles.css';

function Protected() {
  const { me, loading } = useAuth();
  const loc = useLocation();
  if (loading) return <Loading />;
  if (!me) return <Navigate to={`/login?next=${encodeURIComponent(loc.pathname + loc.search)}`} replace />;
  if (me.user.mustChangePassword && loc.pathname !== '/settings') return <Navigate to="/settings?tab=account" replace />;
  return <Layout />;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route element={<Protected />}>
            <Route path="/dashboard" element={<Dashboard />} />
            <Route path="/matters" element={<Matters />} />
            <Route path="/matters/:id" element={<MatterDetail />} />
            <Route path="/payments" element={<Payments />} />
            <Route path="/retainers" element={<Retainers />} />
            <Route path="/invoices" element={<Invoices />} />
            <Route path="/reconciliation" element={<Reconciliation />} />
            <Route path="/reconciliation/:id" element={<DiscrepancyDetail />} />
            <Route path="/reports" element={<Reports />} />
            <Route path="/review" element={<ReviewQueue />} />
            <Route path="/settings" element={<Settings />} />
            <Route path="*" element={<Navigate to="/dashboard" replace />} />
          </Route>
        </Routes>
      </BrowserRouter>
    </AuthProvider>
  </StrictMode>,
);
