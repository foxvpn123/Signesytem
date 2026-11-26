import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Eye, Search, Send } from 'lucide-react';
import { AppShell } from '../../components/AppShell';
import { PdfPreviewModal } from '../../components/PdfPreviewModal';
import { StatusLabel } from '../../components/StatusLabel';
import { apiRequest } from '../../lib/api';

interface RequestItem {
  request_id: string;
  customer_name: string;
  signature_mode: string;
  status: string;
  is_test_request: number;
  signed_count: number;
  required_count: number;
  document_id: string | null;
  expires_at: string;
  created_at: string;
}

export function AgentRequestsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const initialStatus = searchParams.get('status') || 'all';

  const [search, setSearch] = useState('');
  const [status, setStatus] = useState(initialStatus);
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [items, setItems] = useState<RequestItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [previewDoc, setPreviewDoc] = useState<{ id: string; requestId: string } | null>(null);

  useEffect(() => {
    const paramStatus = searchParams.get('status') || 'all';
    setStatus(paramStatus);
    setPage(1);
  }, [searchParams]);

  const loadRequests = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        page: String(page),
        pageSize: '10',
      });
      if (search.trim()) params.set('search', search.trim());
      if (status !== 'all') params.set('status', status);
      if (dateFrom) params.set('dateFrom', dateFrom);
      if (dateTo) params.set('dateTo', dateTo);

      const res = await apiRequest<{ items: RequestItem[]; total: number }>(
        `/api/agent/requests?${params.toString()}`
      );
      setItems(res.items);
      setTotal(res.total);
    } finally {
      setLoading(false);
    }
  }, [page, search, status, dateFrom, dateTo]);

  useEffect(() => {
    loadRequests();
  }, [loadRequests]);

  const totalPages = Math.max(1, Math.ceil(total / 10));

  return (
    <AppShell
      title="Signature Requests"
      breadcrumb="Agent Portal / Requests"
      primaryAction={
        <Link
          to="/agent/requests/new"
          className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold text-white bg-[#7A1228] hover:bg-[#610D1F] rounded-lg transition-colors whitespace-nowrap shrink-0"
        >
          <Send className="w-4 h-4" />
          <span>Send Signature Card</span>
        </Link>
      }
    >
      <div className="space-y-5">
        {/* Filter Toolbar */}
        <div className="bg-white border border-neutral-200 rounded-xl p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="relative">
            <Search className="w-4 h-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder="Search customer name or ID..."
              className="w-full pl-9 pr-3 py-2 text-sm border border-neutral-300 rounded-lg"
            />
          </div>

          <select
            value={status}
            onChange={(e) => {
              const next = e.target.value;
              setStatus(next);
              setPage(1);
              setSearchParams(next === 'all' ? {} : { status: next });
            }}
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

          <input
            type="date"
            aria-label="From date"
            value={dateFrom}
            onChange={(e) => {
              setDateFrom(e.target.value);
              setPage(1);
            }}
            className="w-full px-3 py-2 text-sm border border-neutral-300 rounded-lg"
          />

          <input
            type="date"
            aria-label="To date"
            value={dateTo}
            onChange={(e) => {
              setDateTo(e.target.value);
              setPage(1);
            }}
            className="w-full px-3 py-2 text-sm border border-neutral-300 rounded-lg"
          />
        </div>

        {/* Desktop Table */}
        <div className="hidden md:block bg-white border border-neutral-200 rounded-xl overflow-hidden">
          {loading ? (
            <div className="p-6 space-y-3">
              {[1, 2, 3, 4].map((i) => (
                <div key={i} className="h-10 bg-neutral-100 rounded animate-pulse" />
              ))}
            </div>
          ) : items.length === 0 ? (
            <div className="p-10 text-center text-sm text-neutral-500">
              No signature requests match your current filters.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-neutral-200 bg-neutral-50/70 text-xs font-medium text-neutral-500">
                    <th className="py-3 px-5">Request ID</th>
                    <th className="py-3 px-4">Customer Name</th>
                    <th className="py-3 px-4">Progress</th>
                    <th className="py-3 px-4">Status</th>
                    <th className="py-3 px-4">Created</th>
                    <th className="py-3 px-5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100 text-sm">
                  {items.map((item) => (
                    <tr key={item.request_id} className="hover:bg-neutral-50 transition-colors">
                      <td className="py-3 px-5 font-mono text-xs tabular-nums">
                        <Link
                          to={`/agent/requests/${item.request_id}`}
                          className="font-medium text-[#7A1228] hover:underline"
                        >
                          {item.request_id}
                        </Link>
                      </td>
                      <td className="py-3 px-4 font-medium text-neutral-900">
                        {item.customer_name}
                        {item.is_test_request === 1 && (
                          <span className="ml-2 text-xs font-normal text-amber-700">· Test</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-xs text-neutral-600 tabular-nums">
                        {item.signed_count}/{item.required_count} signed
                      </td>
                      <td className="py-3 px-4">
                        <StatusLabel status={item.status} />
                      </td>
                      <td className="py-3 px-4 text-xs text-neutral-500 tabular-nums">
                        {new Date(item.created_at).toLocaleDateString()}
                      </td>
                      <td className="py-3 px-5 text-right space-x-3 whitespace-nowrap">
                        {item.document_id && (
                          <button
                            type="button"
                            onClick={() =>
                              setPreviewDoc({ id: item.document_id!, requestId: item.request_id })
                            }
                            className="inline-flex items-center gap-1 text-xs font-medium text-[#7A1228] hover:underline"
                          >
                            <Eye className="w-3.5 h-3.5" />
                            <span>Preview PDF</span>
                          </button>
                        )}
                        <Link
                          to={`/agent/requests/${item.request_id}`}
                          className="text-xs font-medium text-neutral-700 hover:text-neutral-900 hover:underline"
                        >
                          Details
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Mobile Cards */}
        <div className="md:hidden space-y-3">
          {items.map((item) => (
            <div
              key={item.request_id}
              className="bg-white border border-neutral-200 rounded-xl p-4 space-y-2.5"
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="font-semibold text-sm text-neutral-900">{item.customer_name}</p>
                  <p className="text-xs font-mono text-neutral-500 tabular-nums">{item.request_id}</p>
                </div>
                <StatusLabel status={item.status} />
              </div>
              <div className="flex items-center justify-between text-xs text-neutral-500 pt-2 border-t border-neutral-100">
                <span className="tabular-nums">
                  {item.signed_count}/{item.required_count} signed ·{' '}
                  {new Date(item.created_at).toLocaleDateString()}
                </span>
                <Link
                  to={`/agent/requests/${item.request_id}`}
                  className="font-semibold text-[#7A1228]"
                >
                  Open
                </Link>
              </div>
            </div>
          ))}
        </div>

        {/* Pagination */}
        <div className="flex items-center justify-between text-xs text-neutral-600">
          <span className="tabular-nums">
            Showing {items.length} of {total} requests
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => setPage((p) => p - 1)}
              className="px-3 py-1.5 border border-neutral-300 bg-white rounded-lg disabled:opacity-40"
            >
              Previous
            </button>
            <span className="tabular-nums">
              Page {page} of {totalPages}
            </span>
            <button
              type="button"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => p + 1)}
              className="px-3 py-1.5 border border-neutral-300 bg-white rounded-lg disabled:opacity-40"
            >
              Next
            </button>
          </div>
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
