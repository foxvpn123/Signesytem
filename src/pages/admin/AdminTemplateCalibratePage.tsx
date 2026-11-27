import React, { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Eye, FileCheck2, Save } from 'lucide-react';
import { onIdTokenChanged } from 'firebase/auth';
import { AppShell } from '../../components/AppShell';
import { PdfCanvasViewer } from '../../components/PdfCanvasViewer';
import { useToast } from '../../components/ToastProvider';
import { auth } from '../../lib/firebase';
import { apiRequest, buildApiUrl } from '../../lib/api';

interface BoxCoords {
  normX: number;
  normY: number;
  normWidth: number;
  normHeight: number;
}

interface TemplateDetail {
  templateId: string;
  name: string;
  version: number;
  pageWidth: number;
  pageHeight: number;
  rotation: number;
  principalBox: BoxCoords;
  spouseBox: BoxCoords;
  isActive: boolean;
}

type DragMode =
  | { target: 'principal' | 'spouse'; action: 'move' | 'resize'; startX: number; startY: number; initialBox: BoxCoords }
  | null;

export function AdminTemplateCalibratePage() {
  const [searchParams] = useSearchParams();
  const { showToast } = useToast();

  const [templates, setTemplates] = useState<TemplateDetail[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [principalBox, setPrincipalBox] = useState<BoxCoords>({
    normX: 0.1274,
    normY: 0.794,
    normWidth: 0.2371,
    normHeight: 0.048,
  });
  const [spouseBox, setSpouseBox] = useState<BoxCoords>({
    normX: 0.6895,
    normY: 0.794,
    normWidth: 0.1927,
    normHeight: 0.048,
  });
  const [showSampleSigs, setShowSampleSigs] = useState(true);
  const [authHeader, setAuthHeader] = useState<string | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [testingPdf, setTestingPdf] = useState(false);
  const [testPdfUrl, setTestPdfUrl] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const [dragState, setDragState] = useState<DragMode>(null);

  useEffect(() => {
    const unsubscribe = onIdTokenChanged(auth, async (user) => {
      if (user) {
        const token = await user.getIdToken();
        setAuthHeader(`Bearer ${token}`);
      } else {
        setAuthHeader(undefined);
      }
    });
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    apiRequest<{ templates: TemplateDetail[] }>('/api/admin/templates').then((res) => {
      setTemplates(res.templates);
      const paramId = searchParams.get('templateId');
      const target =
        res.templates.find((t) => t.templateId === paramId) ||
        res.templates.find((t) => t.isActive) ||
        res.templates[0];
      if (target) {
        setSelectedId(target.templateId);
        setPrincipalBox(target.principalBox);
        setSpouseBox(target.spouseBox);
      }
    });
  }, [searchParams]);

  const currentTpl = templates.find((t) => t.templateId === selectedId);

  const handleSelectTemplate = (id: string) => {
    setSelectedId(id);
    const tpl = templates.find((t) => t.templateId === id);
    if (tpl) {
      setPrincipalBox(tpl.principalBox);
      setSpouseBox(tpl.spouseBox);
    }
  };

  useEffect(() => {
    if (!dragState) return;
    const handleMove = (e: PointerEvent) => {
      const stage = stageRef.current;
      if (!stage) return;
      const rect = stage.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const dx = (e.clientX - dragState.startX) / rect.width;
      const dy = (e.clientY - dragState.startY) / rect.height;
      const b = dragState.initialBox;

      const updateBox = (next: BoxCoords) => {
        if (dragState.target === 'principal') setPrincipalBox(next);
        else setSpouseBox(next);
      };

      if (dragState.action === 'move') {
        const clampedX = Math.min(Math.max(0, b.normX + dx), 1 - b.normWidth);
        const clampedY = Math.min(Math.max(0, b.normY + dy), 1 - b.normHeight);
        updateBox({ ...b, normX: +clampedX.toFixed(4), normY: +clampedY.toFixed(4) });
      } else {
        const clampedW = Math.min(Math.max(0.05, b.normWidth + dx), 1 - b.normX);
        const clampedH = Math.min(Math.max(0.02, b.normHeight + dy), 1 - b.normY);
        updateBox({ ...b, normWidth: +clampedW.toFixed(4), normHeight: +clampedH.toFixed(4) });
      }
    };

    const handleUp = () => setDragState(null);
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
    };
  }, [dragState]);

  const toPdfPts = (box: BoxCoords) => {
    const w = currentTpl?.pageWidth ?? 595.28;
    const h = currentTpl?.pageHeight ?? 841.89;
    return {
      x: (box.normX * w).toFixed(1),
      y: ((1 - box.normY - box.normHeight) * h).toFixed(1),
      width: (box.normWidth * w).toFixed(1),
      height: (box.normHeight * h).toFixed(1),
    };
  };

  const handleSaveVersion = async () => {
    if (!selectedId) return;
    setSaving(true);
    try {
      const res = await apiRequest<{ templateId: string; version: number }>(
        `/api/admin/templates/${selectedId}/calibrate`,
        {
          method: 'POST',
          body: JSON.stringify({
            principalBox,
            spouseBox,
            activate: true,
          }),
        }
      );
      showToast(`Saved calibrated configuration as v${res.version} (Active).`, 'success');
      const list = await apiRequest<{ templates: TemplateDetail[] }>('/api/admin/templates');
      setTemplates(list.templates);
      setSelectedId(res.templateId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to save calibration.', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleGenerateTestPdf = async () => {
    if (!selectedId) return;
    setTestingPdf(true);
    try {
      const blob = await apiRequest<Blob>(`/api/admin/templates/${selectedId}/test-pdf`, {
        method: 'POST',
        body: JSON.stringify({ principalBox, spouseBox, includeSpouse: true }),
      });
      if (testPdfUrl) URL.revokeObjectURL(testPdfUrl);
      const url = URL.createObjectURL(blob);
      setTestPdfUrl(url);
      showToast('Test PDF generated using server PDF-lib engine.', 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Test PDF generation failed.', 'error');
    } finally {
      setTestingPdf(false);
    }
  };

  const renderRectOverlay = (
    target: 'principal' | 'spouse',
    box: BoxCoords,
    label: string,
    accentColor: string
  ) => (
    <div
      onPointerDown={(e) => {
        e.preventDefault();
        setDragState({
          target,
          action: 'move',
          startX: e.clientX,
          startY: e.clientY,
          initialBox: box,
        });
      }}
      style={{
        left: `${box.normX * 100}%`,
        top: `${box.normY * 100}%`,
        width: `${box.normWidth * 100}%`,
        height: `${box.normHeight * 100}%`,
        borderColor: accentColor,
      }}
      className="absolute border-2 bg-white/35 cursor-move select-none flex items-center justify-center group"
    >
      <span
        style={{ backgroundColor: accentColor }}
        className="absolute -top-5 left-0 px-1.5 py-0.5 text-[10px] font-semibold text-white whitespace-nowrap rounded-t"
      >
        {label}
      </span>

      {showSampleSigs && (
        <svg viewBox="0 0 220 60" className="w-[88%] h-[82%] pointer-events-none">
          <path
            d={
              target === 'principal'
                ? 'M14 42 C32 10, 56 48, 84 22 C108 6, 128 46, 158 26 C176 16, 192 38, 208 24'
                : 'M18 36 C42 14, 68 48, 96 20 C118 8, 142 42, 174 24 C190 16, 200 32, 208 28'
            }
            fill="none"
            stroke="#111827"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
        </svg>
      )}

      {/* Resize Handle */}
      <div
        onPointerDown={(e) => {
          e.stopPropagation();
          e.preventDefault();
          setDragState({
            target,
            action: 'resize',
            startX: e.clientX,
            startY: e.clientY,
            initialBox: box,
          });
        }}
        style={{ backgroundColor: accentColor }}
        className="absolute -bottom-1.5 -right-1.5 w-3.5 h-3.5 rounded-sm cursor-nwse-resize border border-white"
        title="Drag to resize"
      />
    </div>
  );

  const pPts = toPdfPts(principalBox);
  const sPts = toPdfPts(spouseBox);

  return (
    <AppShell
      title="PDF Template Calibration Tool"
      breadcrumb="Admin Portal / Templates / Calibrate"
      primaryAction={
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={testingPdf || !selectedId}
            onClick={handleGenerateTestPdf}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-neutral-800 bg-white border border-neutral-300 hover:bg-neutral-50 rounded-lg whitespace-nowrap"
          >
            <FileCheck2 className="w-3.5 h-3.5" />
            <span>{testingPdf ? 'Generating...' : 'Generate Test PDF'}</span>
          </button>
          <button
            type="button"
            disabled={saving || !selectedId}
            onClick={handleSaveVersion}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#7A1228] hover:bg-[#610D1F] rounded-lg whitespace-nowrap"
          >
            <Save className="w-3.5 h-3.5" />
            <span>{saving ? 'Saving...' : 'Save & Version Configuration'}</span>
          </button>
        </div>
      }
    >
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
        {/* Interactive PDF Calibration Canvas */}
        <div className="xl:col-span-2 bg-white border border-neutral-200 rounded-xl p-4 sm:p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-neutral-900">
                Visual Signature Placement Stage
              </h2>
              <p className="text-xs text-neutral-500">
                Drag or resize only the two lower signature placement boxes above the Sinhala labels. Upper signature boxes remain unused.
              </p>
            </div>
            <label className="inline-flex items-center gap-2 text-xs font-medium text-neutral-700 cursor-pointer">
              <input
                type="checkbox"
                checked={showSampleSigs}
                onChange={(e) => setShowSampleSigs(e.target.checked)}
                className="accent-[#7A1228]"
              />
              <span>Preview Sample Signatures</span>
            </label>
          </div>

          <div
            ref={stageRef}
            className="relative w-full border border-neutral-300 bg-white select-none overflow-hidden"
          >
            {selectedId && authHeader && (
              <PdfCanvasViewer
                sourceUrl={buildApiUrl(`/api/admin/templates/${selectedId}/pdf`)}
                authHeader={authHeader}
                scale={1.5}
              />
            )}
            {renderRectOverlay('principal', principalBox, 'Principal (Bottom-Left)', '#7A1228')}
            {renderRectOverlay('spouse', spouseBox, 'Spouse (Bottom-Right)', '#0369A1')}
          </div>
        </div>

        {/* Coordinate Controls & Test PDF Preview */}
        <div className="space-y-5">
          <div className="bg-white border border-neutral-200 rounded-xl p-5 space-y-4">
            <div>
              <label className="block text-xs font-medium text-neutral-500 mb-1.5">
                Base Template Version
              </label>
              <select
                value={selectedId}
                onChange={(e) => handleSelectTemplate(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-neutral-300 rounded-lg bg-white"
              >
                {templates.map((t) => (
                  <option key={t.templateId} value={t.templateId}>
                    v{t.version} — {t.name} {t.isActive ? '(Active)' : ''}
                  </option>
                ))}
              </select>
            </div>

            {currentTpl && (
              <div className="text-xs text-neutral-500 font-mono tabular-nums pt-2 border-t border-neutral-100">
                Page: {currentTpl.pageWidth.toFixed(2)} &times; {currentTpl.pageHeight.toFixed(2)} pt · Rotation: {currentTpl.rotation}&deg;
              </div>
            )}
          </div>

          {/* Principal Box Coordinates */}
          <div className="bg-white border border-neutral-200 rounded-xl p-5 space-y-3">
            <h3 className="text-sm font-semibold text-[#7A1228]">
              Position A — Principal Life Assured
            </h3>
            <p className="text-xs text-neutral-500 font-mono tabular-nums">
              PDF Points: x={pPts.x}, y={pPts.y}, w={pPts.width}, h={pPts.height}
            </p>
            <div className="grid grid-cols-2 gap-2.5 text-xs">
              {(['normX', 'normY', 'normWidth', 'normHeight'] as const).map((field) => (
                <label key={field} className="space-y-1">
                  <span className="text-neutral-500 block">{field}</span>
                  <input
                    type="number"
                    step="0.001"
                    min="0"
                    max="1"
                    value={principalBox[field]}
                    onChange={(e) =>
                      setPrincipalBox((prev) => ({
                        ...prev,
                        [field]: Number(e.target.value),
                      }))
                    }
                    className="w-full px-2.5 py-1.5 font-mono border border-neutral-300 rounded-lg tabular-nums"
                  />
                </label>
              ))}
            </div>
          </div>

          {/* Spouse Box Coordinates */}
          <div className="bg-white border border-neutral-200 rounded-xl p-5 space-y-3">
            <h3 className="text-sm font-semibold text-sky-700">
              Position B — Insured Spouse
            </h3>
            <p className="text-xs text-neutral-500 font-mono tabular-nums">
              PDF Points: x={sPts.x}, y={sPts.y}, w={sPts.width}, h={sPts.height}
            </p>
            <div className="grid grid-cols-2 gap-2.5 text-xs">
              {(['normX', 'normY', 'normWidth', 'normHeight'] as const).map((field) => (
                <label key={field} className="space-y-1">
                  <span className="text-neutral-500 block">{field}</span>
                  <input
                    type="number"
                    step="0.001"
                    min="0"
                    max="1"
                    value={spouseBox[field]}
                    onChange={(e) =>
                      setSpouseBox((prev) => ({
                        ...prev,
                        [field]: Number(e.target.value),
                      }))
                    }
                    className="w-full px-2.5 py-1.5 font-mono border border-neutral-300 rounded-lg tabular-nums"
                  />
                </label>
              ))}
            </div>
          </div>

          {testPdfUrl && (
            <div className="bg-white border border-neutral-200 rounded-xl p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-neutral-900">Generated Test PDF</h3>
                <a
                  href={testPdfUrl}
                  download={`TestCalibration_v${currentTpl?.version || 1}.pdf`}
                  className="inline-flex items-center gap-1 text-xs font-medium text-[#7A1228] hover:underline"
                >
                  <Eye className="w-3.5 h-3.5" />
                  <span>Download Test PDF</span>
                </a>
              </div>
              <div className="border border-neutral-200 rounded overflow-hidden">
                <PdfCanvasViewer sourceUrl={testPdfUrl} scale={1.1} />
              </div>
            </div>
          )}
        </div>
      </div>
    </AppShell>
  );
}
