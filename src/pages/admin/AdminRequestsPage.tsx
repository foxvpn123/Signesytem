import { useCallback, useEffect, useState } from 'react';
import { Eye, Search } from 'lucide-react';
import { AppShell } from '../../components/AppShell';
import { PdfPreviewModal } from '../../components/PdfPreviewModal';
import { StatusLabel } from '../../components/StatusLabel';
import { useToast } from '../../components/ToastProvider';
import { apiRequest } from '../../lib/api';

interface AdminRequestRow {
  request_id: string;
  agent_code: string;
  customer_name: string;
  signature_mode: string;
  status: string;
  is_test_request: number;
  document_id: string | null;
  created_at: string;
}

export function AdminRequestsPage() {
  const { showToast } = useToast();
  const [items, setItems] = useState<AdminRequestRow[]>([]);
  const [search, setSearch] = useState('');
  const [agentCode, setAgentCode] = useState('');
  const [status, setStatus] = useState('all');
  const [loading, setLoading] = useState(true);
  const [previewDoc, setPreviewDoc] = useState<{ id: string; requestId: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (search.trim()) params.set('search', search.trim());
      if (agentCode.trim()) params.set('agentCode', agentCode.trim());
      if (status !== 'all') params.set('status', status);
      const res = await apiRequest<{ items: AdminRequestRow[] }>(`/api/admin/requests?${params.toString()}`);
      setItems(res.items);
    } finally {
      setLoading(false);
    }
  }, [search, agentCode, status]);

  useEffect(() => {
    load();
  }, [load]);

  const transitionStatus = async (requestId: string, nextStatus: 'ready_for_review' | 'completed' | 'revoked') => {
    try {
      await apiRequest(`/api/admin/requests/${requestId}/status`, {
        method: 'POST',
        body: JSON.stringify({ status: nextStatus }),
      });
      showToast(`Request ${requestId} updated to ${nextStatus.replace(/_/g, ' ')}.`, 'success');
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Status update failed.', 'error');
    }
  };

  return (
    <AppShell title="All Signature Requests" breadcrumb="Admin Portal / Signature Requests">
      <div className="space-y-5">
        <div className="bg-white border border-neutral-200 rounded-xl p-4 grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="relative">
            <Search className="w-4 h-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Customer name or request ID..."
              className="w-full pl-9 pr-3 py-2 text-sm border border-neutral-300 rounded-lg"
            />
          </div>
          <input
            type="text"
            value={agentCode}
            onChange={(e) => setAgentCode(e.target.value)}
            placeholder="Filter by agent code..."
            className="w-full px-3 py-2 text-sm font-mono uppercase border border-neutral-300 rounded-lg"
          />
          <select
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            className="w-full px-3 py-2 text-sm border border-neutral-300 rounded-lg bg-white"
          >
            <option value="all">All Statuses</option>
            <option value="pending">Pending</option>
            <option value="partially_signed">Partially Signed</option>
            <option value="signatures_collected">Signatures Collected</option>
            <option value="ready_for_review">Ready for Review</option>
            <option value="completed">Completed</option>
            <option value="expired">Expired</option>
            <option value="revoked">Revoked</option>
          </select>
        </div>

        <div className="bg-white border border-neutral-200 rounded-xl overflow-hidden">
          {loading ? (
            <div className="p-6 text-sm text-neutral-500">Loading signature requests...</div>
          ) : items.length === 0 ? (
            <div className="p-10 text-center text-sm text-neutral-500">No requests found.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-neutral-200 bg-neutral-50/70 text-xs font-medium text-neutral-500">
                    <th className="py-3 px-5">Request ID</th>
                    <th className="py-3 px-4">Agent</th>
                    <th className="py-3 px-4">Customer</th>
                    <th className="py-3 px-4">Status</th>
                    <th className="py-3 px-4">Created</th>
                    <th className="py-3 px-5 text-right">Compliance Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100 text-sm">
                  {items.map((row) => (
                    <tr key={row.request_id} className="hover:bg-neutral-50">
                      <td className="py-3 px-5 font-mono text-xs tabular-nums">{row.request_id}</td>
                      <td className="py-3 px-4 font-mono text-xs text-neutral-700">{row.agent_code}</td>
                      <td className="py-3 px-4 font-medium text-neutral-900">
                        {row.customer_name}
                        {row.is_test_request === 1 && (
                          <span className="ml-2 text-xs font-normal text-amber-700">· Test</span>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        <StatusLabel status={row.status} />
                      </td>
                      <td className="py-3 px-4 text-xs text-neutral-500 tabular-nums">
                        {new Date(row.created_at).toLocaleDateString()}
                      </td>
                      <td className="py-3 px-5 text-right space-x-2.5 whitespace-nowrap">
                        {row.document_id && (
                          <button
                            type="button"
                            onClick={() =>
                              setPreviewDoc({ id: row.document_id!, requestId: row.request_id })
                            }
                            className="inline-flex items-center gap-1 text-xs font-medium text-[#7A1228] hover:underline"
                          >
                            <Eye className="w-3.5 h-3.5" />
                            <span>Preview</span>
                          </button>
                        )}
                        {row.status === 'signatures_collected' && (
                          <button
                            type="button"
                            onClick={() => transitionStatus(row.request_id, 'ready_for_review')}
                            className="text-xs font-medium text-neutral-700 hover:underline"
                          >
                            Mark Ready for Review
                          </button>
                        )}
                        {(row.status === 'signatures_collected' || row.status === 'ready_for_review') && (
                          <button
                            type="button"
                            onClick={() => transitionStatus(row.request_id, 'completed')}
                            className="text-xs font-semibold text-emerald-700 hover:underline"
                          >
                            Complete Compliance
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      <PdfPreviewModal
        open={Boolean(previewDoc)}
        documentId={previewDoc?.id ?? null}
        requestId={previewDoc?.requestId}
        onClose={() => setPreviewDoc(null)}
      />
    </AppShell>
  );
}
