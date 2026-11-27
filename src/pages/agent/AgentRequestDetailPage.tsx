import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Download, Eye, Printer, RefreshCw, ShieldAlert } from 'lucide-react';
import { AppShell } from '../../components/AppShell';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { PdfPreviewModal } from '../../components/PdfPreviewModal';
import { StatusLabel } from '../../components/StatusLabel';
import { useToast } from '../../components/ToastProvider';
import { apiRequest, buildApiUrl } from '../../lib/api';

interface RequestDetailData {
  request: {
    request_id: string;
    customer_name: string;
    agent_code: string;
    signature_mode: 'principal_only' | 'principal_and_spouse';
    status: string;
    is_test_request: number;
    template_id: string;
    template_version: number;
    expires_at: string;
    created_at: string;
    updated_at: string;
    replaces_request_id: string | null;
    replaced_by_request_id: string | null;
  };
  assignments: Array<{
    assignment_id: string;
    role: 'principal' | 'spouse';
    status: string;
    signed_at: string | null;
  }>;
  document: {
    document_id: string;
    filename: string;
    checksum_sha256: string;
    template_version: number;
    generated_at: string;
  } | null;
  history: Array<{
    event_id: string;
    actor_role: string;
    action: string;
    created_at: string;
  }>;
}

export function AgentRequestDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { showToast } = useToast();

  const [data, setData] = useState<RequestDetailData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [revokeOpen, setRevokeOpen] = useState(false);
  const [processing, setProcessing] = useState(false);

  const loadDetail = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    try {
      const res = await apiRequest<RequestDetailData>(`/api/agent/requests/${id}`);
      setData(res);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load request.');
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    loadDetail();
  }, [loadDetail]);

  const handleRevoke = async () => {
    if (!id) return;
    setProcessing(true);
    try {
      await apiRequest(`/api/agent/requests/${id}/revoke`, { method: 'POST' });
      setRevokeOpen(false);
      showToast('Signature request revoked.', 'success');
      await loadDetail();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to revoke request.', 'error');
    } finally {
      setProcessing(false);
    }
  };

  const handleCreateReplacement = async () => {
    if (!data) return;
    setProcessing(true);
    try {
      const res = await apiRequest<{ request: { request_id: string } }>('/api/agent/requests', {
        method: 'POST',
        body: JSON.stringify({
          customerName: data.request.customer_name,
          signatureMode: data.request.signature_mode,
          isTestRequest: data.request.is_test_request === 1,
          replacesRequestId: data.request.request_id,
        }),
      });
      showToast('Replacement request created.', 'success');
      navigate(`/agent/requests/${res.request.request_id}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to create replacement request.', 'error');
    } finally {
      setProcessing(false);
    }
  };

  const handleDownload = async () => {
    if (!data?.document) return;
    const res = await apiRequest<{ url: string; filename: string }>(
      `/api/documents/${data.document.document_id}/download-token`,
      { method: 'POST' }
    );
    const link = document.createElement('a');
    link.href = `${buildApiUrl(res.url)}?download=1`;
    link.download = res.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  return (
    <AppShell
      title={data ? `Request ${data.request.request_id}` : 'Request Details'}
      breadcrumb="Agent Portal / Requests / Detail"
    >
      <div className="space-y-6">
        <Link
          to="/agent/requests"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-neutral-600 hover:text-neutral-900"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Back to All Requests</span>
        </Link>

        {loading && (
          <div className="bg-white border border-neutral-200 rounded-xl p-8 text-sm text-neutral-500">
            Loading request details...
          </div>
        )}

        {error && (
          <div className="p-4 bg-red-50 border border-red-200 rounded-xl text-sm text-[#A61C3C]">
            {error}
          </div>
        )}

        {data && !loading && (
          <>
            {/* Summary Header Card */}
            <div className="bg-white border border-neutral-200 rounded-xl p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="space-y-1">
                <div className="flex items-center gap-3">
                  <h2 className="text-lg font-bold text-neutral-900">{data.request.customer_name}</h2>
                  <StatusLabel status={data.request.status} />
                </div>
                <p className="text-xs text-neutral-500 font-mono tabular-nums">
                  {data.request.request_id} · Template v{data.request.template_version} · Expires{' '}
                  {new Date(data.request.expires_at).toLocaleString()}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {data.document && (
                  <>
                    <button
                      type="button"
                      onClick={() => setPreviewOpen(true)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-neutral-800 bg-white border border-neutral-300 hover:bg-neutral-50 rounded-lg"
                    >
                      <Eye className="w-3.5 h-3.5" />
                      <span>Preview Signature Card</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setPreviewOpen(true)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-neutral-800 bg-white border border-neutral-300 hover:bg-neutral-50 rounded-lg"
                    >
                      <Printer className="w-3.5 h-3.5" />
                      <span>Print PDF</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleDownload}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-[#7A1228] hover:bg-[#610D1F] rounded-lg"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Download PDF</span>
                    </button>
                  </>
                )}

                {!['completed', 'revoked'].includes(data.request.status) && (
                  <button
                    type="button"
                    onClick={() => setRevokeOpen(true)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#A61C3C] bg-white border border-[#A61C3C]/30 hover:bg-red-50 rounded-lg"
                  >
                    <ShieldAlert className="w-3.5 h-3.5" />
                    <span>Revoke</span>
                  </button>
                )}

                {['expired', 'revoked', 'signatures_collected'].includes(data.request.status) && (
                  <button
                    type="button"
                    disabled={processing}
                    onClick={handleCreateReplacement}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-neutral-700 bg-white border border-neutral-300 hover:bg-neutral-50 rounded-lg"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Create Replacement Request</span>
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              {/* Signer Assignments */}
              <div className="bg-white border border-neutral-200 rounded-xl overflow-hidden">
                <div className="px-5 py-4 border-b border-neutral-200">
                  <h3 className="text-sm font-semibold text-neutral-900">Signer Progress</h3>
                </div>
                <div className="divide-y divide-neutral-100">
                  {data.assignments.map((asg) => (
                    <div key={asg.assignment_id} className="px-5 py-4 flex items-center justify-between gap-4">
                      <div>
                        <p className="text-sm font-medium text-neutral-900">
                          {asg.role === 'principal'
                            ? 'Principal Life Assured (Bottom-Left)'
                            : 'Insured Spouse (Bottom-Right)'}
                        </p>
                        <p className="text-xs text-neutral-500 tabular-nums">
                          {asg.signed_at
                            ? `Signed ${new Date(asg.signed_at).toLocaleString()}`
                            : 'Awaiting customer signature via mobile link'}
                        </p>
                      </div>
                      <StatusLabel status={asg.status} />
                    </div>
                  ))}
                </div>
                {data.document && (
                  <div className="px-5 py-3.5 bg-neutral-50 border-t border-neutral-200 text-xs text-neutral-600 space-y-1">
                    <p className="font-medium text-neutral-900">
                      Generated Document: {data.document.filename}
                    </p>
                    <p className="font-mono text-[11px] break-all text-neutral-500">
                      SHA-256: {data.document.checksum_sha256}
                    </p>
                  </div>
                )}
              </div>

              {/* Audit History */}
              <div className="bg-white border border-neutral-200 rounded-xl overflow-hidden">
                <div className="px-5 py-4 border-b border-neutral-200">
                  <h3 className="text-sm font-semibold text-neutral-900">Request History</h3>
                </div>
                <ul className="divide-y divide-neutral-100">
                  {data.history.map((evt) => (
                    <li key={evt.event_id} className="px-5 py-3 flex items-center justify-between text-xs">
                      <span className="font-medium text-neutral-800">
                        {evt.action.replace(/_/g, ' ')} ({evt.actor_role})
                      </span>
                      <span className="text-neutral-500 tabular-nums">
                        {new Date(evt.created_at).toLocaleString()}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </>
        )}
      </div>

      <PdfPreviewModal
        open={previewOpen}
        documentId={data?.document?.document_id ?? null}
        requestId={data?.request.request_id}
        onClose={() => setPreviewOpen(false)}
      />

      <ConfirmDialog
        open={revokeOpen}
        title="Revoke Signature Request"
        description="Revoking this request immediately invalidates all active customer signing links. This action cannot be undone."
        confirmLabel="Revoke Request"
        destructive
        loading={processing}
        onConfirm={handleRevoke}
        onCancel={() => setRevokeOpen(false)}
      />
    </AppShell>
  );
}
