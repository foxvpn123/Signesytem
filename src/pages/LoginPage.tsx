import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AlertCircle, BadgeCheck, Eye, EyeOff, Lock, PenTool, Shield } from 'lucide-react';
import { ApiError } from '../lib/api';
import { useAuth } from '../contexts/AuthContext';

export function LoginPage() {
  const { actor, firebaseUser, loading, loginWithAgentCode } = useAuth();
  const navigate = useNavigate();

  const [agentCode, setAgentCode] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (loading || !firebaseUser || !actor) return;
    if (actor.role === 'admin' && actor.emailVerified) {
      navigate('/admin/dashboard', { replace: true });
    } else if (actor.agentStatus === 'active') {
      navigate('/agent/dashboard', { replace: true });
    } else {
      navigate('/pending-approval', { replace: true });
    }
  }, [actor, firebaseUser, loading, navigate]);

  const handleAgentLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const resolved = await loginWithAgentCode(agentCode, password);
      if (resolved?.agentStatus === 'active') {
        navigate('/agent/dashboard', { replace: true });
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === 'AGENT_PENDING_APPROVAL') {
        navigate('/pending-approval', {
          state: {
            registeredAgentCode: agentCode.trim().toUpperCase().replace(/\s+/g, ''),
            agentStatus: 'pending_approval',
            message: err.message,
          },
        });
        return;
      }
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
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
        <h1 className="text-2xl font-bold tracking-tight text-neutral-900">
          Janashakthi SignFlow
        </h1>
        <p className="text-sm text-neutral-600">
          Agent Portal Sign In
        </p>
      </div>

      <div className="mt-8 sm:mx-auto sm:w-full sm:max-w-md">
        <div className="bg-white border border-neutral-200 rounded-xl p-6 sm:p-8 space-y-6">
          {error && (
            <div className="flex items-start gap-2.5 p-3.5 bg-red-50 border border-red-200 rounded-lg text-sm text-[#A61C3C]">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <form onSubmit={handleAgentLogin} className="space-y-4">
            <div>
              <label htmlFor="login-agent-code" className="block text-sm font-medium text-neutral-700 mb-1.5">
                Agent Code
              </label>
              <div className="relative">
                <BadgeCheck className="w-4 h-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  id="login-agent-code"
                  type="text"
                  required
                  autoComplete="username"
                  autoCapitalize="characters"
                  value={agentCode}
                  onChange={(e) => setAgentCode(e.target.value)}
                  placeholder="AGL00004545 or AGL/L/12345"
                  className="w-full pl-9 pr-3.5 py-2.5 text-sm font-mono uppercase border border-neutral-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#7A1228]/20 focus:border-[#7A1228]"
                />
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label htmlFor="login-password" className="block text-sm font-medium text-neutral-700">
                  Password
                </label>
                <Link to="/forgot-password" className="text-xs font-medium text-[#7A1228] hover:underline">
                  Forgot Password?
                </Link>
              </div>
              <div className="relative">
                <Lock className="w-4 h-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  id="login-password"
                  type={showPassword ? 'text' : 'password'}
                  required
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter your password"
                  className="w-full pl-9 pr-10 py-2.5 text-sm border border-neutral-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#7A1228]/20 focus:border-[#7A1228]"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-neutral-400 hover:text-neutral-700 rounded"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="w-full py-2.5 px-4 text-sm font-semibold text-white bg-[#7A1228] hover:bg-[#610D1F] rounded-lg transition-colors disabled:opacity-60"
            >
              {submitting ? 'Signing in...' : 'Login'}
            </button>
          </form>

          <div className="pt-4 border-t border-neutral-100 space-y-3 text-center text-sm">
            <p className="text-neutral-600">
              New insurance agent?{' '}
              <Link to="/register" className="font-semibold text-[#7A1228] hover:underline">
                Register New Agent
              </Link>
            </p>
            <div>
              <Link
                to="/admin/login"
                className="inline-flex items-center gap-1.5 text-xs font-medium text-neutral-500 hover:text-[#7A1228] transition-colors"
              >
                <Shield className="w-3.5 h-3.5" />
                <span>Administrator Login</span>
              </Link>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
