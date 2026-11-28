import React from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ToastProvider } from './components/ToastProvider';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { AdminLoginPage } from './pages/AdminLoginPage';
import { ForgotPasswordPage } from './pages/ForgotPasswordPage';
import { LoginPage } from './pages/LoginPage';
import { PendingApprovalPage } from './pages/PendingApprovalPage';
import { RegisterPage } from './pages/RegisterPage';
import { CustomerSignPage } from './pages/CustomerSignPage';
import { AgentDashboardPage } from './pages/agent/AgentDashboardPage';
import { AgentRequestDetailPage } from './pages/agent/AgentRequestDetailPage';
import { AgentRequestsPage } from './pages/agent/AgentRequestsPage';
import { AgentSettingsPage } from './pages/agent/AgentSettingsPage';
import { NewRequestPage } from './pages/agent/NewRequestPage';
import { AdminAgentsPage } from './pages/admin/AdminAgentsPage';
import { AdminAuditLogsPage } from './pages/admin/AdminAuditLogsPage';
import { AdminDashboardPage } from './pages/admin/AdminDashboardPage';
import { AdminDocumentsPage } from './pages/admin/AdminDocumentsPage';
import { AdminRequestsPage } from './pages/admin/AdminRequestsPage';
import { AdminSettingsPage } from './pages/admin/AdminSettingsPage';
import { AdminTemplateCalibratePage } from './pages/admin/AdminTemplateCalibratePage';
import { AdminTemplatesPage } from './pages/admin/AdminTemplatesPage';

function LoadingScreen() {
  return (
    <div className="min-h-screen bg-[#F8F9FA] flex items-center justify-center p-6 text-sm text-neutral-500">
      Loading Janashakthi SignFlow...
    </div>
  );
}

function RequireActiveAgent({ children }: { children: React.ReactNode }) {
  const { firebaseUser, actor, loading } = useAuth();
  if (loading) return <LoadingScreen />;
  if (!firebaseUser || !actor) return <Navigate to="/login" replace />;
  if (actor.role === 'admin' && actor.emailVerified) return <>{children}</>;
  if (actor.agentStatus !== 'active') {
    return <Navigate to="/pending-approval" replace />;
  }
  return <>{children}</>;
}

function RequireAdmin({ children }: { children: React.ReactNode }) {
  const { firebaseUser, actor, loading } = useAuth();
  if (loading) return <LoadingScreen />;
  if (!firebaseUser || !actor) return <Navigate to="/admin/login" replace />;
  if (actor.role !== 'admin' || !actor.emailVerified) {
    if (actor.agentStatus === 'active') {
      return <Navigate to="/agent/dashboard" replace />;
    }
    return <Navigate to="/login" replace />;
  }
  return <>{children}</>;
}

function RootRedirect() {
  const { firebaseUser, actor, loading } = useAuth();
  if (loading) return <LoadingScreen />;
  if (!firebaseUser || !actor) return <Navigate to="/login" replace />;
  if (actor.role === 'admin' && actor.emailVerified) return <Navigate to="/admin/dashboard" replace />;
  if (actor.agentStatus === 'active') {
    return <Navigate to="/agent/dashboard" replace />;
  }
  return <Navigate to="/pending-approval" replace />;
}

export default function App() {
  return (
    <ErrorBoundary>
      <ToastProvider>
        <AuthProvider>
          <BrowserRouter>
            <Routes>
              <Route path="/" element={<RootRedirect />} />
              <Route path="/login" element={<LoginPage />} />
              <Route path="/admin/login" element={<AdminLoginPage />} />
              <Route path="/register" element={<RegisterPage />} />
              <Route path="/forgot-password" element={<ForgotPasswordPage />} />
              <Route path="/pending-approval" element={<PendingApprovalPage />} />

              {/* Public Mobile-First Customer Signing Route */}
              <Route path="/sign/:token" element={<CustomerSignPage />} />

              {/* Agent Portal Routes */}
              <Route
                path="/agent/dashboard"
                element={
                  <RequireActiveAgent>
                    <AgentDashboardPage />
                  </RequireActiveAgent>
                }
              />
              <Route
                path="/agent/requests"
                element={
                  <RequireActiveAgent>
                    <AgentRequestsPage />
                  </RequireActiveAgent>
                }
              />
              <Route
                path="/agent/requests/new"
                element={
                  <RequireActiveAgent>
                    <NewRequestPage />
                  </RequireActiveAgent>
                }
              />
              <Route
                path="/agent/requests/:id"
                element={
                  <RequireActiveAgent>
                    <AgentRequestDetailPage />
                  </RequireActiveAgent>
                }
              />
              <Route
                path="/agent/settings"
                element={
                  <RequireActiveAgent>
                    <AgentSettingsPage />
                  </RequireActiveAgent>
                }
              />

              {/* Administrator Portal Routes */}
              <Route
                path="/admin/dashboard"
                element={
                  <RequireAdmin>
                    <AdminDashboardPage />
                  </RequireAdmin>
                }
              />
              <Route
                path="/admin/agents"
                element={
                  <RequireAdmin>
                    <AdminAgentsPage pendingOnly={false} />
                  </RequireAdmin>
                }
              />
              <Route
                path="/admin/approvals"
                element={
                  <RequireAdmin>
                    <AdminAgentsPage pendingOnly={true} />
                  </RequireAdmin>
                }
              />
              <Route
                path="/admin/requests"
                element={
                  <RequireAdmin>
                    <AdminRequestsPage />
                  </RequireAdmin>
                }
              />
              <Route
                path="/admin/documents"
                element={
                  <RequireAdmin>
                    <AdminDocumentsPage />
                  </RequireAdmin>
                }
              />
              <Route
                path="/admin/templates"
                element={
                  <RequireAdmin>
                    <AdminTemplatesPage />
                  </RequireAdmin>
                }
              />
              <Route
                path="/admin/templates/calibrate"
                element={
                  <RequireAdmin>
                    <AdminTemplateCalibratePage />
                  </RequireAdmin>
                }
              />
              <Route
                path="/admin/audit-logs"
                element={
                  <RequireAdmin>
                    <AdminAuditLogsPage />
                  </RequireAdmin>
                }
              />
              <Route
                path="/admin/settings"
                element={
                  <RequireAdmin>
                    <AdminSettingsPage />
                  </RequireAdmin>
                }
              />

              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </BrowserRouter>
        </AuthProvider>
      </ToastProvider>
    </ErrorBoundary>
  );
}
