import { useCallback, useEffect, useState } from 'react';
import { Download, Eye, Search } from 'lucide-react';
import { AppShell } from '../../components/AppShell';
import { PdfPreviewModal } from '../../components/PdfPreviewModal';
import { StatusLabel } from '../../components/StatusLabel';
import { apiRequest, buildApiUrl } from '../../lib/api';

interface DocumentRow {
  document_id: string;
  request_id: string;
  agent_code: string;
  customer_name: string;
  template_version: number;
  checksum_sha256: string;
  filename: string;
  request_status: string;
  is_test_request: number;
  generated_at: string;
}

export function AdminDocumentsPage() {
  const [docs, setDocs] = useState<DocumentRow[]>([]);
  const [search, setSearch] = useState('');
  const [agentCode, setAgentCode] = useState('');
  const [status, setStatus] = useState('all');
  const [dateFrom, setDateFrom] = useState('');
  const [loading, setLoading] = useState(true);
  const [previewDoc, setPreviewDoc] = useState<{ id: string; requestId: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (search.trim()) params.set('search', search.trim());
      if (agentCode.trim()) params.set('agentCode', agentCode.trim());
      if (status !== 'all') params.set('status', status);
      if (dateFrom) params.set('dateFrom', dateFrom);
      const res = await apiRequest<{ documents: DocumentRow[] }>(
        `/api/admin/documents?${params.toString()}`
      );
      setDocs(res.documents);
    } finally {
      setLoading(false);
    }
  }, [search, agentCode, status, dateFrom]);

  useEffect(() => {
    load();
  }, [load]);

  const handleDownload = async (docId: string) => {
    const res = await apiRequest<{ url: string; filename: string }>(
      `/api/documents/${docId}/download-token`,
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
    <AppShell title="Document Management" breadcrumb="Admin Portal / Document Management">
      <div className="space-y-5">
        <div className="bg-white border border-neutral-200 rounded-xl p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="relative">
            <Search className="w-4 h-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search customer name or filename..."
              className="w-full pl-9 pr-3 py-2 text-sm border border-neutral-300 rounded-lg"
            />
          </div>
          <input
            type="text"
            value={agentCode}
            onChange={(e) => setAgentCode(e.target.value)}
            placeholder="Agent code..."
            className="w-full px-3 py-2 text-sm font-mono uppercase border border-neutral-300 rounded-lg"
          />
          <select
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            className="w-full px-3 py-2 text-sm border border-neutral-300 rounded-lg bg-white"
          >
            <option value="all">All Statuses</option>
            <option value="signatures_collected">Signatures Collected</option>
            <option value="ready_for_review">Ready for Review</option>
            <option value="completed">Completed</option>
          </select>
          <input
            type="date"
            value={dateFrom}
            onChange={(e) => setDateFrom(e.target.value)}
            className="w-full px-3 py-2 text-sm border border-neutral-300 rounded-lg"
          />
        </div>

        <div className="bg-white border border-neutral-200 rounded-xl overflow-hidden">
          {loading ? (
            <div className="p-6 text-sm text-neutral-500">Loading generated documents...</div>
          ) : docs.length === 0 ? (
            <div className="p-10 text-center text-sm text-neutral-500">
              No generated signature cards found.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-neutral-200 bg-neutral-50/70 text-xs font-medium text-neutral-500">
                    <th className="py-3 px-5">Filename</th>
                    <th className="py-3 px-4">Customer</th>
                    <th className="py-3 px-4">Agent</th>
                    <th className="py-3 px-4">Template</th>
                    <th className="py-3 px-4">Status</th>
                    <th className="py-3 px-4">Generated</th>
                    <th className="py-3 px-5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100 text-sm">
                  {docs.map((doc) => (
                    <tr key={doc.document_id} className="hover:bg-neutral-50">
                      <td className="py-3 px-5 font-mono text-xs text-neutral-900">
                        {doc.filename}
                      </td>
                      <td className="py-3 px-4 font-medium text-neutral-900">
                        {doc.customer_name}
                        {doc.is_test_request === 1 && (
                          <span className="ml-2 text-xs font-normal text-amber-700">· Test</span>
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono text-xs text-neutral-700">{doc.agent_code}</td>
                      <td className="py-3 px-4 text-xs text-neutral-600 tabular-nums">
                        v{doc.template_version}
                      </td>
                      <td className="py-3 px-4">
                        <StatusLabel status={doc.request_status} />
                      </td>
                      <td className="py-3 px-4 text-xs text-neutral-500 tabular-nums">
                        {new Date(doc.generated_at).toLocaleString()}
                      </td>
                      <td className="py-3 px-5 text-right space-x-3 whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() =>
                            setPreviewDoc({ id: doc.document_id, requestId: doc.request_id })
                          }
                          className="inline-flex items-center gap-1 text-xs font-medium text-[#7A1228] hover:underline"
                        >
                          <Eye className="w-3.5 h-3.5" />
                          <span>Preview</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDownload(doc.document_id)}
                          className="inline-flex items-center gap-1 text-xs font-medium text-neutral-800 hover:underline"
                        >
                          <Download className="w-3.5 h-3.5" />
                          <span>Download</span>
                        </button>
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
