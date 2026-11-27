import { useEffect, useState } from 'react';
import { Download, Printer, X } from 'lucide-react';
import { apiRequest, buildApiUrl } from '../lib/api';
import { PdfCanvasViewer } from './PdfCanvasViewer';

interface PdfPreviewModalProps {
  open: boolean;
  documentId: string | null;
  requestId?: string;
  onClose: () => void;
}

export function PdfPreviewModal({ open, documentId, requestId, onClose }: PdfPreviewModalProps) {
  const [streamUrl, setStreamUrl] = useState<string | null>(null);
  const [filename, setFilename] = useState<string>('SignatureCard.pdf');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open || !documentId) {
      setStreamUrl(null);
      setError(null);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);
    apiRequest<{ url: string; filename: string }>(`/api/documents/${documentId}/download-token`, {
      method: 'POST',
    })
      .then((res) => {
        if (!cancelled) {
          setStreamUrl(buildApiUrl(res.url));
          setFilename(res.filename);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Unable to authorize document preview.');
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [open, documentId]);

  if (!open) return null;

  const handleDownload = async () => {
    if (!documentId) return;
    const res = await apiRequest<{ url: string; filename: string }>(`/api/documents/${documentId}/download-token`, {
      method: 'POST',
    });
    const link = document.createElement('a');
    link.href = `${buildApiUrl(res.url)}?download=1`;
    link.download = res.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const handlePrint = async () => {
    if (!documentId) return;
    const res = await apiRequest<{ url: string }>(`/api/documents/${documentId}/download-token`, {
      method: 'POST',
    });
    const pdfRes = await fetch(buildApiUrl(res.url));
    const blob = await pdfRes.blob();
    const blobUrl = URL.createObjectURL(blob);
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    iframe.src = blobUrl;
    document.body.appendChild(iframe);
    iframe.onload = () => {
      iframe.contentWindow?.focus();
      iframe.contentWindow?.print();
      setTimeout(() => {
        iframe.remove();
        URL.revokeObjectURL(blobUrl);
      }, 60_000);
    };
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/55">
      <div className="max-w-4xl w-full max-h-[92vh] bg-white border border-neutral-200 rounded-xl shadow-2xl flex flex-col overflow-hidden">
        <div className="flex items-center justify-between gap-4 px-5 py-3.5 border-b border-neutral-200 bg-neutral-50">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-neutral-900 truncate">
              {filename}
            </h3>
            {requestId && (
              <p className="text-xs text-neutral-500 font-mono tabular-nums">{requestId}</p>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handlePrint}
              disabled={!streamUrl}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-neutral-700 bg-white border border-neutral-300 hover:bg-neutral-50 rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
            >
              <Printer className="w-3.5 h-3.5" />
              Print PDF
            </button>
            <button
              type="button"
              onClick={handleDownload}
              disabled={!streamUrl}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-[#7A1228] hover:bg-[#610D1F] rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
            >
              <Download className="w-3.5 h-3.5" />
              Download PDF
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close preview"
              className="p-1.5 text-neutral-500 hover:text-neutral-900 rounded-lg"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto bg-neutral-100 p-4 sm:p-6">
          {loading && (
            <div className="py-16 text-center text-sm text-neutral-500">
              Authorizing short-lived document access...
            </div>
          )}
          {error && (
            <div className="p-4 bg-white border border-neutral-200 rounded-lg text-sm text-[#A61C3C]">
              {error}
            </div>
          )}
          {streamUrl && !loading && !error && (
            <div className="max-w-2xl mx-auto border border-neutral-300 shadow-sm bg-white">
              <PdfCanvasViewer sourceUrl={streamUrl} scale={1.6} />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
