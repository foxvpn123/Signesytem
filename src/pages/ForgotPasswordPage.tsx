import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { BadgeCheck, CheckCircle2, PenTool } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';

export function ForgotPasswordPage() {
  const { requestAgentPasswordReset } = useAuth();
  const [agentCode, setAgentCode] = useState('');
  const [confirmationMessage, setConfirmationMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const msg = await requestAgentPasswordReset(agentCode);
      setConfirmationMessage(msg);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to process password reset request.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#F8F9FA] flex flex-col justify-center py-12 px-4 sm:px-6 lg:px-8">
      <div className="sm:mx-auto sm:w-full sm:max-w-md space-y-2 text-center">
        <div className="inline-flex items-center justify-center w-12 h-12 rounded-xl bg-[#7A1228] text-white mx-auto">
          <PenTool className="w-6 h-6" />
        </div>
        <h1 className="text-2xl font-bold tracking-tight text-neutral-900">Reset Agent Password</h1>
        <p className="text-sm text-neutral-600">
          Enter your company Agent Code to trigger a password reset email to your registered address.
        </p>
      </div>

      <div className="mt-8 sm:mx-auto sm:w-full sm:max-w-md">
        <div className="bg-white border border-neutral-200 rounded-xl p-6 sm:p-8 space-y-5">
          {confirmationMessage ? (
            <div className="space-y-4 text-center">
              <CheckCircle2 className="w-10 h-10 text-emerald-700 mx-auto" />
              <p className="text-sm text-neutral-700 leading-relaxed">
                {confirmationMessage}
              </p>
              <Link
                to="/login"
                className="inline-block w-full py-2.5 px-4 text-sm font-semibold text-white bg-[#7A1228] hover:bg-[#610D1F] rounded-lg transition-colors"
              >
                Return to Agent Login
              </Link>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-4">
              {error && (
                <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-[#A61C3C]">
                  {error}
                </div>
              )}
              <div>
                <label htmlFor="reset-agent-code" className="block text-sm font-medium text-neutral-700 mb-1.5">
                  Agent Code
                </label>
                <div className="relative">
                  <BadgeCheck className="w-4 h-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    id="reset-agent-code"
                    type="text"
                    required
                    autoCapitalize="characters"
                    value={agentCode}
                    onChange={(e) => setAgentCode(e.target.value)}
                    placeholder="AGL00004545 or AGL/L/12345"
                    className="w-full pl-9 pr-3.5 py-2.5 text-sm font-mono uppercase border border-neutral-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#7A1228]/20 focus:border-[#7A1228]"
                  />
                </div>
              </div>
              <button
                type="submit"
                disabled={submitting}
                className="w-full py-2.5 px-4 text-sm font-semibold text-white bg-[#7A1228] hover:bg-[#610D1F] rounded-lg transition-colors disabled:opacity-60"
              >
                {submitting ? 'Submitting...' : 'Send Reset Link'}
              </button>
              <div className="text-center pt-2">
                <Link to="/login" className="text-sm font-medium text-[#7A1228] hover:underline">
                  Back to Agent Login
                </Link>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
