import { useState } from 'react';
import { AppShell } from '../../components/AppShell';
import { StatusLabel } from '../../components/StatusLabel';
import { useToast } from '../../components/ToastProvider';
import { useAuth } from '../../contexts/AuthContext';

export function AgentSettingsPage() {
  const { actor, tokenExpiryHours, activeTemplate, requestAgentPasswordReset, requestAdminPasswordReset } = useAuth();
  const { showToast } = useToast();
  const [sendingReset, setSendingReset] = useState(false);

  const handleResetPassword = async () => {
    if (!actor) return;
    setSendingReset(true);
    try {
      if (actor.agentCode) {
        const msg = await requestAgentPasswordReset(actor.agentCode);
        showToast(msg, 'success');
      } else if (actor.email) {
        await requestAdminPasswordReset(actor.email);
        showToast('Password reset link sent to your registered email.', 'success');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to send reset email.', 'error');
    } finally {
      setSendingReset(false);
    }
  };

  return (
    <AppShell title="Agent Settings" breadcrumb="Agent Portal / Settings">
      <div className="max-w-2xl space-y-6">
        <div className="bg-white border border-neutral-200 rounded-xl p-6 space-y-4">
          <h2 className="text-sm font-semibold text-neutral-900">Agent Account Profile</h2>
          <div className="divide-y divide-neutral-100 text-sm">
            <div className="py-3 flex justify-between gap-4">
              <span className="text-neutral-500">Full Name</span>
              <span className="font-medium text-neutral-900">{actor?.fullName}</span>
            </div>
            <div className="py-3 flex justify-between gap-4">
              <span className="text-neutral-500">Agent Code</span>
              <span className="font-mono font-medium text-neutral-900">{actor?.agentCode || '—'}</span>
            </div>
            <div className="py-3 flex justify-between gap-4">
              <span className="text-neutral-500">Email Address</span>
              <span className="font-medium text-neutral-900">{actor?.email}</span>
            </div>
            <div className="py-3 flex justify-between gap-4">
              <span className="text-neutral-500">Account Status</span>
              <StatusLabel status={actor?.agentStatus || 'active'} />
            </div>
          </div>
        </div>

        <div className="bg-white border border-neutral-200 rounded-xl p-6 space-y-4">
          <h2 className="text-sm font-semibold text-neutral-900">Active Policy &amp; Template Rules</h2>
          <div className="divide-y divide-neutral-100 text-sm">
            <div className="py-3 flex justify-between gap-4">
              <span className="text-neutral-500">Signing Link Expiration</span>
              <span className="font-mono tabular-nums text-neutral-900">{tokenExpiryHours} hours</span>
            </div>
            <div className="py-3 flex justify-between gap-4">
              <span className="text-neutral-500">Official Master Template</span>
              <span className="text-neutral-900">
                {activeTemplate ? `${activeTemplate.name} (v${activeTemplate.version})` : 'Not configured'}
              </span>
            </div>
          </div>
        </div>

        <div className="bg-white border border-neutral-200 rounded-xl p-6 flex items-center justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold text-neutral-900">Password &amp; Security</h3>
            <p className="text-xs text-neutral-500 mt-0.5">
              Send a Firebase password reset link to your registered email address.
            </p>
          </div>
          <button
            type="button"
            disabled={sendingReset}
            onClick={handleResetPassword}
            className="px-4 py-2 text-xs font-medium text-neutral-800 bg-white border border-neutral-300 hover:bg-neutral-50 rounded-lg whitespace-nowrap shrink-0"
          >
            {sendingReset ? 'Sending...' : 'Reset Password'}
          </button>
        </div>
      </div>
    </AppShell>
  );
}
