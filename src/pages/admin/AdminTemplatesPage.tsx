import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, Sliders, Upload } from 'lucide-react';
import { AppShell } from '../../components/AppShell';
import { useToast } from '../../components/ToastProvider';
import { apiRequest } from '../../lib/api';

interface TemplateItem {
  templateId: string;
  name: string;
  version: number;
  checksumSha256: string;
  pageWidth: number;
  pageHeight: number;
  rotation: number;
  isActive: boolean;
  updatedBy: string | null;
  createdAt: string;
}

export function AdminTemplatesPage() {
  const { showToast } = useToast();
  const [templates, setTemplates] = useState<TemplateItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [uploadName, setUploadName] = useState('Janashakthi Official Signature Card');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{ templates: TemplateItem[] }>('/api/admin/templates');
      setTemplates(res.templates);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      showToast('Please select a valid PDF document.', 'error');
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      showToast('PDF file exceeds 10MB limit.', 'error');
      return;
    }
    setUploading(true);
    try {
      const buffer = await file.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      let binary = '';
      for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      const pdfBase64 = btoa(binary);
      const res = await apiRequest<{ templateId: string; version: number }>(
        '/api/admin/templates/upload',
        {
          method: 'POST',
          body: JSON.stringify({
            name: uploadName.trim() || file.name,
            pdfBase64,
          }),
        }
      );
      showToast(`Uploaded template v${res.version} and set as active.`, 'success');
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Template upload failed.', 'error');
    } finally {
      setUploading(false);
      e.target.value = '';
    }
  };

  const handleActivate = async (templateId: string) => {
    try {
      await apiRequest(`/api/admin/templates/${templateId}/activate`, { method: 'POST' });
      showToast('Template version activated.', 'success');
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Activation failed.', 'error');
    }
  };

  return (
    <AppShell
      title="PDF Templates"
      breadcrumb="Admin Portal / PDF Templates"
      primaryAction={
        <Link
          to="/admin/templates/calibrate"
          className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#7A1228] hover:bg-[#610D1F] rounded-lg whitespace-nowrap"
        >
          <Sliders className="w-3.5 h-3.5" />
          <span>Open Calibration Tool</span>
        </Link>
      }
    >
      <div className="space-y-6">
        {/* Upload New Master PDF */}
        <div className="bg-white border border-neutral-200 rounded-xl p-6 space-y-4">
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-neutral-900">
              Upload Official PDF Master Template
            </h2>
            <p className="text-xs text-neutral-600">
              Upload the untouched company-provided PDF template (e.g., Signacher card .pdf). The original PDF layout, Sinhala typography, and graphics are preserved byte-for-byte.
            </p>
          </div>
          <div className="flex flex-col sm:flex-row gap-3 items-stretch sm:items-center">
            <input
              type="text"
              value={uploadName}
              onChange={(e) => setUploadName(e.target.value)}
              placeholder="Template display name"
              className="flex-1 px-3.5 py-2 text-sm border border-neutral-300 rounded-lg"
            />
            <label className="inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium text-neutral-800 bg-white border border-neutral-300 hover:bg-neutral-50 rounded-lg cursor-pointer whitespace-nowrap">
              <Upload className="w-4 h-4" />
              <span>{uploading ? 'Uploading...' : 'Select PDF File'}</span>
              <input
                type="file"
                accept="application/pdf,.pdf"
                disabled={uploading}
                onChange={handleFileUpload}
                className="hidden"
              />
            </label>
          </div>
        </div>

        {/* Version History */}
        <div className="bg-white border border-neutral-200 rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-neutral-200">
            <h2 className="text-sm font-semibold text-neutral-900">Template Versions</h2>
          </div>
          {loading ? (
            <div className="p-6 text-sm text-neutral-500">Loading template versions...</div>
          ) : templates.length === 0 ? (
            <div className="p-8 text-center text-sm text-[#A61C3C]">
              Template configuration error: No official PDF template is currently loaded.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-neutral-200 bg-neutral-50/70 text-xs font-medium text-neutral-500">
                    <th className="py-3 px-5">Version</th>
                    <th className="py-3 px-4">Template Name</th>
                    <th className="py-3 px-4">Dimensions</th>
                    <th className="py-3 px-4">SHA-256 Checksum</th>
                    <th className="py-3 px-4">State</th>
                    <th className="py-3 px-5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100 text-sm">
                  {templates.map((tpl) => (
                    <tr key={tpl.templateId} className="hover:bg-neutral-50">
                      <td className="py-3 px-5 font-mono text-xs font-semibold tabular-nums">
                        v{tpl.version}
                      </td>
                      <td className="py-3 px-4 font-medium text-neutral-900">{tpl.name}</td>
                      <td className="py-3 px-4 font-mono text-xs text-neutral-600 tabular-nums">
                        {tpl.pageWidth.toFixed(1)} &times; {tpl.pageHeight.toFixed(1)} pt ({tpl.rotation}&deg;)
                      </td>
                      <td className="py-3 px-4 font-mono text-xs text-neutral-500">
                        {tpl.checksumSha256.slice(0, 16)}&hellip;
                      </td>
                      <td className="py-3 px-4">
                        {tpl.isActive ? (
                          <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            Active
                          </span>
                        ) : (
                          <span className="text-xs text-neutral-500">Archived</span>
                        )}
                      </td>
                      <td className="py-3 px-5 text-right space-x-3 whitespace-nowrap">
                        <Link
                          to={`/admin/templates/calibrate?templateId=${tpl.templateId}`}
                          className="text-xs font-medium text-[#7A1228] hover:underline"
                        >
                          Calibrate
                        </Link>
                        {!tpl.isActive && (
                          <button
                            type="button"
                            onClick={() => handleActivate(tpl.templateId)}
                            className="text-xs font-medium text-neutral-800 hover:underline"
                          >
                            Set Active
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
    </AppShell>
  );
}
