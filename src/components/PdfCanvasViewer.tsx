import { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface PdfCanvasViewerProps {
  sourceUrl?: string;
  pdfData?: ArrayBuffer | Uint8Array;
  authHeader?: string;
  scale?: number;
  className?: string;
  onPageDimensions?: (dims: { width: number; height: number; cssWidth: number; cssHeight: number }) => void;
}

export function PdfCanvasViewer({
  sourceUrl,
  pdfData,
  authHeader,
  scale = 1.5,
  className = '',
  onPageDimensions,
}: PdfCanvasViewerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;

    async function renderPdf() {
      setLoading(true);
      setError(null);
      try {
        let buffer: ArrayBuffer;
        if (pdfData) {
          buffer = pdfData instanceof Uint8Array ? pdfData.slice().buffer : pdfData;
        } else if (sourceUrl) {
          const res = await fetch(sourceUrl, {
            headers: authHeader ? { Authorization: authHeader } : undefined,
          });
          if (!res.ok) {
            throw new Error(`Unable to load PDF preview (${res.status}).`);
          }
          buffer = await res.arrayBuffer();
        } else {
          throw new Error('No PDF source provided.');
        }

        const loadingTask = pdfjsLib.getDocument({ data: buffer });
        const pdf = await loadingTask.promise;
        if (cancelled) return;

        const page = await pdf.getPage(1);
        if (cancelled) return;

        const viewport = page.getViewport({ scale });
        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = '100%';
        canvas.style.height = 'auto';

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        renderTask = page.render({ canvasContext: ctx, viewport, canvas });
        await renderTask.promise;
        if (cancelled) return;

        const rect = canvas.getBoundingClientRect();
        onPageDimensions?.({
          width: viewport.width / scale,
          height: viewport.height / scale,
          cssWidth: rect.width,
          cssHeight: rect.height,
        });
        setLoading(false);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to render PDF document.');
          setLoading(false);
        }
      }
    }

    renderPdf();
    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [sourceUrl, pdfData, authHeader, scale, onPageDimensions]);

  if (error) {
    return (
      <div className="p-6 text-sm text-[#A61C3C] bg-neutral-50 border border-neutral-200 rounded-lg">
        {error}
      </div>
    );
  }

  return (
    <div className={`relative bg-white ${className}`}>
      {loading && (
        <div className="absolute inset-0 flex items-center justify-center bg-neutral-50/80 z-10 min-h-[260px]">
          <span className="text-xs font-medium text-neutral-500">Rendering official PDF document...</span>
        </div>
      )}
      <canvas ref={canvasRef} className="block w-full h-auto" />
    </div>
  );
}
