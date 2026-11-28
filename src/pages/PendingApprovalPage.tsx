import React, { useEffect } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Clock, LogOut, RefreshCw, ShieldAlert } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';

interface PendingLocationState {
  justRegistered?: boolean;
  registeredAgentCode?: string;
  agentStatus?: string;
  message?: string;
}

export function PendingApprovalPage() {
  const { actor, firebaseUser, loading, profileError, refreshProfile, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const state = (location.state as PendingLocationState | null) || null;

  useEffect(() => {
    if (loading) return;
    if (!firebaseUser && !state?.registeredAgentCode) {
      navigate('/login', { replace: true });
      return;
    }
    if (firebaseUser && actor) {
      if (actor.role === 'admin' && actor.emailVerified) {
        navigate('/admin/dashboard', { replace: true });
      } else if (actor.agentStatus === 'active') {
        navigate('/agent/dashboard', { replace: true });
      }
    }
  }, [actor, firebaseUser, loading, navigate, state?.registeredAgentCode]);

  if (loading) {
    return (
      <div className="min-h-screen bg-[#F8F9FA] flex items-center justify-center p-6 text-sm text-neutral-500">
        Checking account status...
      </div>
    );
  }

  // Newly registered (unauthenticated) view
  if (!actor && state?.registeredAgentCode) {
    return (
      <div className="min-h-screen bg-[#F8F9FA] flex items-center justify-center p-4 sm:p-6">
        <div className="max-w-lg w-full bg-white border border-neutral-200 rounded-xl p-6 sm:p-8 space-y-6">
          <div className="flex items-start gap-3">
            <Clock className="w-6 h-6 text-amber-700 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <h1 className="text-lg font-bold text-neutral-900">
                Account Pending Administrator Approval
              </h1>
              <p className="text-sm text-neutral-600 leading-relaxed">
                {state.message ||
                  `Your agent profile (${state.registeredAgentCode}) has been received and is awaiting approval by a Janashakthi administrator.`}
              </p>
            </div>
          </div>

          <div className="border-t border-neutral-100 pt-4 space-y-2 text-xs text-neutral-500">
            <div className="flex justify-between">
              <span>Agent Code</span>
              <span className="font-mono font-medium text-neutral-900">{state.registeredAgentCode}</span>
            </div>
            <div className="flex justify-between">
              <span>Approval State</span>
              <span className="font-medium text-neutral-900 capitalize">
                {(state.agentStatus || 'pending_approval').replace(/_/g, ' ')}
              </span>
            </div>
          </div>

          <div className="pt-2 flex flex-wrap gap-3 justify-between items-center">
            <Link
              to="/login"
              className="inline-flex items-center justify-center px-4 py-2 text-sm font-semibold text-white bg-[#7A1228] hover:bg-[#610D1F] rounded-lg transition-colors"
            >
              Return to Agent Login
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (!actor) {
    return (
      <div className="min-h-screen bg-[#F8F9FA] flex items-center justify-center p-4 sm:p-6">
        <div className="max-w-md w-full bg-white border border-neutral-200 rounded-xl p-6 space-y-4">
          <div className="flex items-start gap-3">
            <ShieldAlert className="w-6 h-6 text-[#A61C3C] shrink-0 mt-0.5" />
            <div className="space-y-1">
              <h1 className="text-lg font-bold text-neutral-900">Unable to Verify Account Status</h1>
              <p className="text-sm text-neutral-600">
                {profileError || 'The SignFlow backend could not verify your session.'}
              </p>
            </div>
          </div>
          <div className="flex items-center justify-between pt-2">
            <button
              type="button"
              onClick={() => refreshProfile()}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-[#7A1228] hover:bg-[#610D1F] rounded-lg"
            >
              <RefreshCw className="w-4 h-4" />
              Retry
            </button>
            <button
              type="button"
              onClick={async () => {
                await logout();
                navigate('/login');
              }}
              className="inline-flex items-center gap-1.5 text-sm font-medium text-neutral-600 hover:text-[#A61C3C]"
            >
              <LogOut className="w-4 h-4" />
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#F8F9FA] flex items-center justify-center p-4 sm:p-6">
      <div className="max-w-lg w-full bg-white border border-neutral-200 rounded-xl p-6 sm:p-8 space-y-6">
        <div className="space-y-5">
          <div className="flex items-start gap-3">
            {actor.agentStatus === 'rejected' || actor.agentStatus === 'suspended' ? (
              <ShieldAlert className="w-6 h-6 text-[#A61C3C] shrink-0 mt-0.5" />
            ) : (
              <Clock className="w-6 h-6 text-amber-700 shrink-0 mt-0.5" />
            )}
            <div className="space-y-1">
              <h1 className="text-lg font-bold text-neutral-900">
                {actor.agentStatus === 'rejected'
                  ? 'Agent Registration Rejected'
                  : actor.agentStatus === 'suspended'
                  ? 'Agent Account Suspended'
                  : 'Account Pending Administrator Approval'}
              </h1>
              <p className="text-sm text-neutral-600 leading-relaxed">
                {actor.agentStatus === 'rejected'
                  ? 'Your agent registration could not be approved. Please contact your branch administrator.'
                  : actor.agentStatus === 'suspended'
                  ? 'Your agent account is currently suspended. Contact compliance or system administration.'
                  : `Your agent profile (${actor.agentCode || 'Pending'}) has been received and is awaiting verification by a Janashakthi administrator.`}
              </p>
            </div>
          </div>

          <div className="border-t border-neutral-100 pt-4 space-y-2 text-xs text-neutral-500">
            <div className="flex justify-between">
              <span>Agent Code</span>
              <span className="font-mono font-medium text-neutral-900">{actor.agentCode || '—'}</span>
            </div>
            <div className="flex justify-between">
              <span>Approval State</span>
              <span className="font-medium text-neutral-900 capitalize">
                {(actor.agentStatus || 'pending_approval').replace(/_/g, ' ')}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap gap-3 pt-2">
            <button
              type="button"
              onClick={() => refreshProfile()}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-[#7A1228] hover:bg-[#610D1F] rounded-lg"
            >
              <RefreshCw className="w-4 h-4" />
              Refresh Status
            </button>
          </div>
        </div>

        <div className="pt-4 border-t border-neutral-200 flex justify-end">
          <button
            type="button"
            onClick={async () => {
              await logout();
              navigate('/login');
            }}
            className="inline-flex items-center gap-1.5 text-sm font-medium text-neutral-600 hover:text-[#A61C3C]"
          >
            <LogOut className="w-4 h-4" />
            Sign Out
          </button>
        </div>
      </div>
    </div>
  );
}
