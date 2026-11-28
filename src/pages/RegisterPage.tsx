import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AlertCircle, Eye, EyeOff, PenTool } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';

export function RegisterPage() {
  const { actor, firebaseUser, loading, registerAgentAccount } = useAuth();
  const navigate = useNavigate();

  const [fullName, setFullName] = useState('');
  const [agentCode, setAgentCode] = useState('');
  const [email, setEmail] = useState('');
  const [mobile, setMobile] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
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

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    if (password.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }

    setSubmitting(true);
    try {
      const result = await registerAgentAccount({
        fullName,
        agentCode,
        email,
        mobile,
        password,
        confirmPassword,
      });
      navigate('/pending-approval', {
        replace: true,
        state: {
          justRegistered: true,
          registeredAgentCode: result.agentCode,
          agentStatus: result.status,
          message: result.message,
        },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Registration failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#F8F9FA] flex flex-col justify-center py-10 px-4 sm:px-6 lg:px-8">
      <div className="sm:mx-auto sm:w-full sm:max-w-lg space-y-2 text-center">
        <div className="inline-flex items-center justify-center w-12 h-12 rounded-xl bg-[#7A1228] text-white mx-auto">
          <PenTool className="w-6 h-6" />
        </div>
        <h1 className="text-2xl font-bold tracking-tight text-neutral-900">
          Agent Registration
        </h1>
        <p className="text-sm text-neutral-600">
          New agent accounts remain pending until approved by a Janashakthi administrator.
        </p>
      </div>

      <div className="mt-7 sm:mx-auto sm:w-full sm:max-w-lg">
        <div className="bg-white border border-neutral-200 rounded-xl p-6 sm:p-8 space-y-5">
          {error && (
            <div className="flex items-start gap-2.5 p-3.5 bg-red-50 border border-red-200 rounded-lg text-sm text-[#A61C3C]">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label htmlFor="reg-name" className="block text-sm font-medium text-neutral-700 mb-1.5">
                  Full Name
                </label>
                <input
                  id="reg-name"
                  type="text"
                  required
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="Kamal Perera"
                  className="w-full px-3.5 py-2.5 text-sm border border-neutral-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#7A1228]/20 focus:border-[#7A1228]"
                />
              </div>

              <div>
                <label htmlFor="reg-code" className="block text-sm font-medium text-neutral-700 mb-1.5">
                  Agent Code
                </label>
                <input
                  id="reg-code"
                  type="text"
                  required
                  autoCapitalize="characters"
                  value={agentCode}
                  onChange={(e) => setAgentCode(e.target.value)}
                  placeholder="AGL00004545 or AGL/L/12345"
                  className="w-full px-3.5 py-2.5 text-sm font-mono uppercase border border-neutral-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#7A1228]/20 focus:border-[#7A1228]"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label htmlFor="reg-email" className="block text-sm font-medium text-neutral-700 mb-1.5">
                  Email Address
                </label>
                <input
                  id="reg-email"
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="kamal@agency.lk"
                  className="w-full px-3.5 py-2.5 text-sm border border-neutral-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#7A1228]/20 focus:border-[#7A1228]"
                />
              </div>

              <div>
                <label htmlFor="reg-mobile" className="block text-sm font-medium text-neutral-700 mb-1.5">
                  Mobile Number
                </label>
                <input
                  id="reg-mobile"
                  type="tel"
                  required
                  value={mobile}
                  onChange={(e) => setMobile(e.target.value)}
                  placeholder="+94 77 123 4567"
                  className="w-full px-3.5 py-2.5 text-sm border border-neutral-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#7A1228]/20 focus:border-[#7A1228]"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label htmlFor="reg-pass" className="block text-sm font-medium text-neutral-700 mb-1.5">
                  Password
                </label>
                <div className="relative">
                  <input
                    id="reg-pass"
                    type={showPassword ? 'text' : 'password'}
                    required
                    minLength={8}
                    autoComplete="new-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Min. 8 characters"
                    className="w-full pl-3.5 pr-10 py-2.5 text-sm border border-neutral-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#7A1228]/20 focus:border-[#7A1228]"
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

              <div>
                <label htmlFor="reg-confirm" className="block text-sm font-medium text-neutral-700 mb-1.5">
                  Confirm Password
                </label>
                <div className="relative">
                  <input
                    id="reg-confirm"
                    type={showConfirmPassword ? 'text' : 'password'}
                    required
                    minLength={8}
                    autoComplete="new-password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Re-enter password"
                    className="w-full pl-3.5 pr-10 py-2.5 text-sm border border-neutral-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#7A1228]/20 focus:border-[#7A1228]"
                  />
                  <button
                    type="button"
                    onClick={() => setShowConfirmPassword((prev) => !prev)}
                    aria-label={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-neutral-400 hover:text-neutral-700 rounded"
                  >
                    {showConfirmPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>
            </div>

            <p className="text-xs text-neutral-500">
              Supported company agent code formats include AGL00004545, AGL/L/12345, JLI/WP/0451, and branch-prefixed codes. After approval, sign in with your Agent Code and Password.
            </p>

            <button
              type="submit"
              disabled={submitting}
              className="w-full py-2.5 px-4 text-sm font-semibold text-white bg-[#7A1228] hover:bg-[#610D1F] rounded-lg transition-colors disabled:opacity-60"
            >
              {submitting ? 'Submitting Registration...' : 'Register Agent Account'}
            </button>
          </form>

          <p className="text-center text-sm text-neutral-600 pt-2 border-t border-neutral-100">
            Already registered?{' '}
            <Link to="/login" className="font-semibold text-[#7A1228] hover:underline">
              Agent Login
            </Link>
          </p>
        </div>
      </div>
    </div>
  );
}
