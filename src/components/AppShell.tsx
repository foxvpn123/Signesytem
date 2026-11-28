import React, { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  CheckSquare,
  Clock,
  FileCheck2,
  FileSpreadsheet,
  FileText,
  LayoutDashboard,
  LogOut,
  Menu,
  PenTool,
  Send,
  Settings,
  Shield,
  Sliders,
  Users,
  X,
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';

interface NavItem {
  label: string;
  to: string;
  icon: typeof LayoutDashboard;
}

const AGENT_NAV: NavItem[] = [
  { label: 'Dashboard', to: '/agent/dashboard', icon: LayoutDashboard },
  { label: 'Send Signature Card', to: '/agent/requests/new', icon: Send },
  { label: 'All Requests', to: '/agent/requests', icon: FileText },
  { label: 'Pending', to: '/agent/requests?status=pending', icon: Clock },
  { label: 'Completed', to: '/agent/requests?status=completed', icon: CheckSquare },
  { label: 'Settings', to: '/agent/settings', icon: Settings },
];

const ADMIN_NAV: NavItem[] = [
  { label: 'Overview', to: '/admin/dashboard', icon: LayoutDashboard },
  { label: 'Agent Management', to: '/admin/agents', icon: Users },
  { label: 'Agent Approvals', to: '/admin/approvals', icon: CheckSquare },
  { label: 'Signature Requests', to: '/admin/requests', icon: FileText },
  { label: 'Document Management', to: '/admin/documents', icon: FileCheck2 },
  { label: 'PDF Templates', to: '/admin/templates', icon: FileSpreadsheet },
  { label: 'Template Calibration', to: '/admin/templates/calibrate', icon: Sliders },
  { label: 'Audit Logs', to: '/admin/audit-logs', icon: Shield },
  { label: 'Security & System Settings', to: '/admin/settings', icon: Settings },
];

export function AppShell({
  title,
  breadcrumb,
  primaryAction,
  children,
}: {
  title: string;
  breadcrumb?: string;
  primaryAction?: React.ReactNode;
  children: React.ReactNode;
}) {
  const { actor, logout, productionSigningEnabled } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [mobileOpen, setMobileOpen] = useState(false);

  const isAdminRoute = location.pathname.startsWith('/admin');
  const navItems = isAdminRoute ? ADMIN_NAV : AGENT_NAV;

  const isActive = (to: string) => {
    const [base, query] = to.split('?');
    if (query) {
      return location.pathname === base && location.search === `?${query}`;
    }
    if (base === '/agent/requests' && location.search.includes('status=')) {
      return false;
    }
    return location.pathname === base || (base !== '/agent/dashboard' && base !== '/admin/dashboard' && location.pathname.startsWith(base + '/'));
  };

  const handleLogout = async () => {
    const targetLogin = actor?.role === 'admin' || isAdminRoute ? '/admin/login' : '/login';
    await logout();
    navigate(targetLogin);
  };

  const SidebarContent = () => (
    <div className="flex flex-col h-full bg-white border-r border-neutral-200">
      <div className="h-16 px-5 flex items-center gap-2.5 border-b border-neutral-200 shrink-0">
        <div className="w-8 h-8 rounded-lg bg-[#7A1228] flex items-center justify-center text-white shrink-0">
          <PenTool className="w-4 h-4" />
        </div>
        <div className="min-w-0">
          <span className="block text-sm font-bold tracking-tight text-neutral-900 whitespace-nowrap truncate">
            Janashakthi SignFlow
          </span>
        </div>
      </div>

      <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-1">
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = isActive(item.to);
          return (
            <Link
              key={item.to}
              to={item.to}
              onClick={() => setMobileOpen(false)}
              className={`flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors whitespace-nowrap ${
                active
                  ? 'bg-[#7A1228]/8 text-[#7A1228]'
                  : 'text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900'
              }`}
            >
              <Icon className="w-4 h-4 shrink-0" />
              <span className="truncate">{item.label}</span>
            </Link>
          );
        })}

        {actor?.role === 'admin' && (
          <div className="pt-4 mt-4 border-t border-neutral-200">
            <Link
              to={isAdminRoute ? '/agent/dashboard' : '/admin/dashboard'}
              onClick={() => setMobileOpen(false)}
              className="flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900 transition-colors whitespace-nowrap"
            >
              <LayoutDashboard className="w-4 h-4 shrink-0" />
              <span>{isAdminRoute ? 'Switch to Agent Portal' : 'Switch to Admin Portal'}</span>
            </Link>
          </div>
        )}
      </nav>

      <div className="p-4 border-t border-neutral-200 space-y-3 shrink-0">
        <div className="text-xs text-neutral-500 space-y-0.5">
          <p className="font-medium text-neutral-900 truncate">{actor?.fullName}</p>
          <p className="truncate">
            {actor?.role === 'admin' ? 'Administrator' : `Agent · ${actor?.agentCode || 'Unassigned'}`}
          </p>
        </div>
        <button
          type="button"
          onClick={handleLogout}
          className="w-full flex items-center gap-2 px-3 py-2 text-sm font-medium text-neutral-700 hover:text-[#A61C3C] hover:bg-neutral-100 rounded-lg transition-colors whitespace-nowrap"
        >
          <LogOut className="w-4 h-4 shrink-0" />
          <span>Logout</span>
        </button>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-[#F8F9FA] flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:block w-64 shrink-0 sticky top-0 h-screen">
        <SidebarContent />
      </aside>

      {/* Mobile Drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="fixed inset-0 bg-black/40" onClick={() => setMobileOpen(false)} />
          <div className="relative w-72 max-w-[85vw] h-full z-10">
            <button
              type="button"
              onClick={() => setMobileOpen(false)}
              aria-label="Close navigation"
              className="absolute top-4 right-3 p-2 text-neutral-500 hover:text-neutral-900"
            >
              <X className="w-5 h-5" />
            </button>
            <SidebarContent />
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-16 bg-white border-b border-neutral-200 px-4 sm:px-8 flex items-center justify-between gap-4 sticky top-0 z-30">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              aria-label="Open navigation"
              className="lg:hidden p-2 -ml-2 text-neutral-600 hover:text-neutral-900 rounded-lg"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="min-w-0">
              {breadcrumb && (
                <p className="text-xs text-neutral-500 truncate">{breadcrumb}</p>
              )}
              <h1 className="text-base sm:text-lg font-semibold text-neutral-900 truncate">
                {title}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {primaryAction}
          </div>
        </header>

        {!productionSigningEnabled && (
          <div className="bg-amber-50 border-b border-amber-200 px-4 sm:px-8 py-2 text-xs text-amber-900">
            Compliance Notice: Live production customer signing is currently disabled pending Legal, Compliance, and Information Security approval. Use Synthetic Test Customer mode for workflow verification.
          </div>
        )}

        <main className="flex-1 p-4 sm:p-8 max-w-[1400px] w-full mx-auto">
          {children}
        </main>
      </div>
    </div>
  );
}
