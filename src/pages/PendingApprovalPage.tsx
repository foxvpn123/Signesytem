import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Clock, LogOut, MailCheck, RefreshCw, ShieldAlert } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../components/ToastProvider';

export function PendingApprovalPage() {
  const {
    actor,
    firebaseUser,
    loading,
    profileError,
    refreshProfile,
    resendVerificationEmail,
    completeGoogleAgentRegistration,
    logout,
  } = useAuth();
  const { showToast } = useToast();
  const navigate = useNavigate();

  const [fullName, setFullName] = useState('');
  const [agentCode, setAgentCode] = useState('');
  const [mobile, setMobile] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!loading && !firebaseUser) {
      navigate('/login', { replace: true });
      return;
    }
    if (!loading && actor) {
      setFullName((prev) => prev || actor.fullName || '');
      if (actor.role === 'admin') {
        navigate('/admin/dashboard', { replace: true });
      } else if (actor.emailVerified && actor.agentStatus === 'active') {
        navigate('/agent/dashboard', { replace: true });
      }
    }
  }, [actor, firebaseUser, loading, navigate]);

  if (loading) {
    return (
      <div className="min-h-screen bg-[#F8F9FA] flex items-center justify-center p-6 text-sm text-neutral-500">
        Checking account status...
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

  const needsAgentProfile = actor.role === 'agent' && actor.agentStatus === null;
  const needsEmailVerification = !actor.emailVerified;

  const handleCompleteProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await completeGoogleAgentRegistration({ fullName, agentCode, mobile });
      showToast('Agent registration submitted for administrator approval.', 'success');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to submit registration.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResendVerification = async () => {
    try {
      await resendVerificationEmail();
      showToast('Verification email sent. Check your inbox.', 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to send verification email.', 'error');
    }
  };

  return (
    <div className="min-h-screen bg-[#F8F9FA] flex items-center justify-center p-4 sm:p-6">
      <div className="max-w-lg w-full bg-white border border-neutral-200 rounded-xl p-6 sm:p-8 space-y-6">
        {needsAgentProfile ? (
          <>
            <div className="space-y-1.5">
              <h1 className="text-xl font-bold text-neutral-900">Complete Agent Registration</h1>
              <p className="text-sm text-neutral-600">
                Signed in as <span className="font-medium text-neutral-900">{actor.email}</span>. Provide your company agent code and mobile number to request access.
              </p>
            </div>
            {error && (
              <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-[#A61C3C]">
                {error}
              </div>
            )}
            <form onSubmit={handleCompleteProfile} className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-neutral-700 mb-1.5">Full Name</label>
                <input
                  type="text"
                  required
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  className="w-full px-3.5 py-2.5 text-sm border border-neutral-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-neutral-700 mb-1.5">Agent Code</label>
                <input
                  type="text"
                  required
                  value={agentCode}
                  onChange={(e) => setAgentCode(e.target.value)}
                  placeholder="AGL/L/1024"
                  className="w-full px-3.5 py-2.5 text-sm font-mono uppercase border border-neutral-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-neutral-700 mb-1.5">Mobile Number</label>
                <input
                  type="tel"
                  required
                  value={mobile}
                  onChange={(e) => setMobile(e.target.value)}
                  placeholder="+94 77 123 4567"
                  className="w-full px-3.5 py-2.5 text-sm border border-neutral-300 rounded-lg"
                />
              </div>
              <button
                type="submit"
                disabled={submitting}
                className="w-full py-2.5 px-4 text-sm font-semibold text-white bg-[#7A1228] hover:bg-[#610D1F] rounded-lg transition-colors"
              >
                {submitting ? 'Submitting...' : 'Submit for Approval'}
              </button>
            </form>
          </>
        ) : (
          <div className="space-y-5">
            <div className="flex items-start gap-3">
              {actor.agentStatus === 'rejected' || actor.agentStatus === 'suspended' ? (
                <ShieldAlert className="w-6 h-6 text-[#A61C3C] shrink-0 mt-0.5" />
              ) : needsEmailVerification ? (
                <MailCheck className="w-6 h-6 text-[#7A1228] shrink-0 mt-0.5" />
              ) : (
                <Clock className="w-6 h-6 text-amber-700 shrink-0 mt-0.5" />
              )}
              <div className="space-y-1">
                <h1 className="text-lg font-bold text-neutral-900">
                  {actor.agentStatus === 'rejected'
                    ? 'Agent Registration Rejected'
                    : actor.agentStatus === 'suspended'
                    ? 'Agent Account Suspended'
                    : needsEmailVerification
                    ? 'Verify Your Email Address'
                    : 'Account Pending Administrator Approval'}
                </h1>
                <p className="text-sm text-neutral-600 leading-relaxed">
                  {actor.agentStatus === 'rejected'
                    ? 'Your agent registration could not be approved. Please contact your branch administrator.'
                    : actor.agentStatus === 'suspended'
                    ? 'Your agent account is currently suspended. Contact compliance or system administration.'
                    : needsEmailVerification
                    ? `A verification email was sent to ${actor.email}. Verify your email first, then wait for administrator approval.`
                    : `Your agent profile (${actor.agentCode}) has been received and is awaiting verification by a Janashakthi administrator.`}
                </p>
              </div>
            </div>

            <div className="border-t border-neutral-100 pt-4 space-y-2 text-xs text-neutral-500">
              <div className="flex justify-between">
                <span>Account Email</span>
                <span className="font-medium text-neutral-900">{actor.email}</span>
              </div>
              <div className="flex justify-between">
                <span>Agent Code</span>
                <span className="font-mono font-medium text-neutral-900">{actor.agentCode || '—'}</span>
              </div>
              <div className="flex justify-between">
                <span>Email Verified</span>
                <span className="font-medium text-neutral-900">{actor.emailVerified ? 'Verified' : 'Pending'}</span>
              </div>
              <div className="flex justify-between">
                <span>Approval State</span>
                <span className="font-medium text-neutral-900 capitalize">
                  {(actor.agentStatus || 'pending_approval').replace(/_/g, ' ')}
                </span>
              </div>
            </div>

            <div className="flex flex-wrap gap-3 pt-2">
              {needsEmailVerification && (
                <button
                  type="button"
                  onClick={handleResendVerification}
                  className="px-4 py-2 text-sm font-medium text-neutral-700 bg-white border border-neutral-300 hover:bg-neutral-50 rounded-lg"
                >
                  Resend Verification Email
                </button>
              )}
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
        )}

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
