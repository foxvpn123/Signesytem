import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { Check, Copy, ExternalLink, MessageCircle, Share2, ShieldAlert } from 'lucide-react';
import { AppShell } from '../../components/AppShell';
import { useToast } from '../../components/ToastProvider';
import { useAuth } from '../../contexts/AuthContext';
import { apiRequest } from '../../lib/api';

interface CreatedLink {
  role: 'principal' | 'spouse';
  assignmentId: string;
  signingUrl: string;
  expiresAt: string;
}

interface CreatedResponse {
  request: {
    request_id: string;
    customer_name: string;
    signature_mode: 'principal_only' | 'principal_and_spouse';
    is_test_request: number;
    expires_at: string;
  };
  links: CreatedLink[];
}

export function NewRequestPage() {
  const { productionSigningEnabled } = useAuth();
  const { showToast } = useToast();

  const [customerName, setCustomerName] = useState('');
  const [signatureMode, setSignatureMode] = useState<'principal_only' | 'principal_and_spouse'>(
    'principal_only'
  );
  const [isTestRequest, setIsTestRequest] = useState(!productionSigningEnabled);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedResponse | null>(null);
  const [copiedRole, setCopiedRole] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await apiRequest<CreatedResponse>('/api/agent/requests', {
        method: 'POST',
        body: JSON.stringify({
          customerName,
          signatureMode,
          isTestRequest,
        }),
      });
      setCreated(res);
      showToast('Signature card request created.', 'success');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create signature request.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopy = async (text: string, role: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedRole(role);
    showToast('Signing link copied to clipboard.', 'success');
    setTimeout(() => setCopiedRole(null), 2000);
  };

  const buildWhatsAppHref = (link: CreatedLink) => {
    const roleText = link.role === 'principal' ? 'Principal Life Assured' : 'Insured Spouse';
    const message = `Janashakthi Life Digital Signature Request (${roleText}): Please open this secure link to submit your signature: ${link.signingUrl}`;
    return `https://wa.me/?text=${encodeURIComponent(message)}`;
  };

  const handleNativeShare = async (link: CreatedLink) => {
    if (!navigator.share) return;
    try {
      await navigator.share({
        title: 'Janashakthi Life — Digital Signature Request',
        text: `Please complete your signature (${link.role === 'principal' ? 'Principal Life Assured' : 'Insured Spouse'}).`,
        url: link.signingUrl,
      });
    } catch {
      // user cancelled share sheet
    }
  };

  return (
    <AppShell title="Send Signature Card" breadcrumb="Agent Portal / Send Signature Card">
      <div className="max-w-2xl space-y-6">
        {!created ? (
          <div className="bg-white border border-neutral-200 rounded-xl p-6 space-y-5">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-neutral-900">
                New Signature Collection Request
              </h2>
              <p className="text-sm text-neutral-600">
                Customer name is used strictly for internal request identification and is never printed onto the official PDF.
              </p>
            </div>

            {!productionSigningEnabled && (
              <div className="flex items-start gap-2.5 p-3.5 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900">
                <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
                <span>
                  Live customer signing is currently disabled pending Legal, Compliance, and InfoSec sign-off. Select Synthetic Test Customer below to verify the workflow.
                </span>
              </div>
            )}

            {error && (
              <div className="p-3.5 bg-red-50 border border-red-200 rounded-lg text-sm text-[#A61C3C]">
                {error}
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-5">
              <div>
                <label htmlFor="req-customer-name" className="block text-sm font-medium text-neutral-700 mb-1.5">
                  Customer Full Name
                </label>
                <input
                  id="req-customer-name"
                  type="text"
                  required
                  minLength={2}
                  maxLength={120}
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                  placeholder="Enter customer full name for internal tracking"
                  className="w-full px-3.5 py-2.5 text-sm border border-neutral-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#7A1228]/20 focus:border-[#7A1228]"
                />
              </div>

              <div className="space-y-2.5">
                <label className="block text-sm font-medium text-neutral-700">
                  Required Signatures
                </label>
                <p className="text-xs text-neutral-500">
                  Select spouse signature only when required by the applicable insurance policy coverage, not marital status alone.
                </p>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                  <button
                    type="button"
                    onClick={() => setSignatureMode('principal_only')}
                    className={`p-4 text-left border rounded-xl transition-colors ${
                      signatureMode === 'principal_only'
                        ? 'border-[#7A1228] bg-[#7A1228]/5'
                        : 'border-neutral-200 hover:border-neutral-300'
                    }`}
                  >
                    <span className="block text-sm font-semibold text-neutral-900">
                      Principal Life Assured Only
                    </span>
                    <span className="block text-xs text-neutral-500 mt-1">
                      Generates 1 single-use signing link (bottom-left signature line).
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setSignatureMode('principal_and_spouse')}
                    className={`p-4 text-left border rounded-xl transition-colors ${
                      signatureMode === 'principal_and_spouse'
                        ? 'border-[#7A1228] bg-[#7A1228]/5'
                        : 'border-neutral-200 hover:border-neutral-300'
                    }`}
                  >
                    <span className="block text-sm font-semibold text-neutral-900">
                      Principal Life Assured + Insured Spouse
                    </span>
                    <span className="block text-xs text-neutral-500 mt-1">
                      Generates 2 independent signer-specific links (left &amp; right lines).
                    </span>
                  </button>
                </div>
              </div>

              <label className="flex items-start gap-3 p-3.5 bg-neutral-50 border border-neutral-200 rounded-lg cursor-pointer">
                <input
                  type="checkbox"
                  checked={isTestRequest}
                  onChange={(e) => setIsTestRequest(e.target.checked)}
                  className="mt-0.5 w-4 h-4 accent-[#7A1228]"
                />
                <span className="text-xs text-neutral-700 leading-relaxed">
                  <strong className="font-semibold text-neutral-900">Synthetic Test Customer</strong> — Use for pre-production verification and synthetic test signatures only.
                </span>
              </label>

              <div className="flex items-center justify-end gap-3 pt-2 border-t border-neutral-100">
                <Link
                  to="/agent/requests"
                  className="px-4 py-2 text-sm font-medium text-neutral-700 bg-white border border-neutral-300 hover:bg-neutral-50 rounded-lg"
                >
                  Cancel
                </Link>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-5 py-2.5 text-sm font-semibold text-white bg-[#7A1228] hover:bg-[#610D1F] rounded-lg transition-colors disabled:opacity-60"
                >
                  {submitting ? 'Generating Secure Links...' : 'Generate Signing Links'}
                </button>
              </div>
            </form>
          </div>
        ) : (
          <div className="bg-white border border-neutral-200 rounded-xl p-6 space-y-6">
            <div className="space-y-1 border-b border-neutral-200 pb-4">
              <p className="text-xs font-mono text-[#7A1228] tabular-nums">{created.request.request_id}</p>
              <h2 className="text-lg font-bold text-neutral-900">
                Signing Links Ready — {created.request.customer_name}
              </h2>
              <p className="text-xs text-neutral-500">
                Links expire {new Date(created.request.expires_at).toLocaleString()}. Share each single-use link directly with its intended signer.
              </p>
            </div>

            <div className="space-y-4">
              {created.links.map((link) => (
                <div key={link.assignmentId} className="border border-neutral-200 rounded-xl p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-neutral-900">
                      {link.role === 'principal' ? 'Principal Life Assured Link' : 'Insured Spouse Link'}
                    </span>
                    <a
                      href={link.signingUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-xs font-medium text-[#7A1228] hover:underline"
                    >
                      <span>Open Link</span>
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                  </div>

                  <div className="p-2.5 bg-neutral-50 border border-neutral-200 rounded-lg text-xs font-mono text-neutral-700 break-all">
                    {link.signingUrl}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleCopy(link.signingUrl, link.role)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-[#7A1228] hover:bg-[#610D1F] rounded-lg transition-colors"
                    >
                      {copiedRole === link.role ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                      <span>{copiedRole === link.role ? 'Copied' : 'Copy Link'}</span>
                    </button>

                    <a
                      href={buildWhatsAppHref(link)}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-neutral-700 bg-white border border-neutral-300 hover:bg-neutral-50 rounded-lg transition-colors"
                    >
                      <MessageCircle className="w-3.5 h-3.5 text-emerald-700" />
                      <span>Share via WhatsApp</span>
                    </a>

                    {typeof navigator !== 'undefined' && typeof navigator.share === 'function' && (
                      <button
                        type="button"
                        onClick={() => handleNativeShare(link)}
                        className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-neutral-700 bg-white border border-neutral-300 hover:bg-neutral-50 rounded-lg transition-colors"
                      >
                        <Share2 className="w-3.5 h-3.5" />
                        <span>Mobile Share</span>
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>

            <div className="flex items-center justify-between pt-2 border-t border-neutral-200">
              <button
                type="button"
                onClick={() => {
                  setCreated(null);
                  setCustomerName('');
                }}
                className="text-sm font-medium text-[#7A1228] hover:underline"
              >
                Create Another Request
              </button>
              <Link
                to={`/agent/requests/${created.request.request_id}`}
                className="px-4 py-2 text-sm font-medium text-white bg-neutral-900 hover:bg-neutral-800 rounded-lg"
              >
                View Request Details
              </Link>
            </div>
          </div>
        )}
      </div>
    </AppShell>
  );
}
