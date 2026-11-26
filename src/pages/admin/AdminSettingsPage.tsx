import React, { useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { AppShell } from '../../components/AppShell';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { useToast } from '../../components/ToastProvider';
import { useAuth } from '../../contexts/AuthContext';
import { apiRequest } from '../../lib/api';

interface SettingsPayload {
  productionSigningEnabled: boolean;
  tokenExpiryHours: number;
  dataRetentionDays: number;
  agentCodePatterns: string[];
  updatedBy: string | null;
  updatedAt: string;
}

export function AdminSettingsPage() {
  const { showToast } = useToast();
  const { refreshProfile } = useAuth();
  const [settings, setSettings] = useState<SettingsPayload | null>(null);
  const [productionEnabled, setProductionEnabled] = useState(false);
  const [tokenExpiryHours, setTokenExpiryHours] = useState(24);
  const [dataRetentionDays, setDataRetentionDays] = useState(365);
  const [patternsText, setPatternsText] = useState('');
  const [confirmEnableOpen, setConfirmEnableOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    apiRequest<SettingsPayload>('/api/admin/settings').then((res) => {
      setSettings(res);
      setProductionEnabled(res.productionSigningEnabled);
      setTokenExpiryHours(res.tokenExpiryHours);
      setDataRetentionDays(res.dataRetentionDays);
      setPatternsText(res.agentCodePatterns.join('\n'));
    });
  }, []);

  const persistSettings = async () => {
    setSaving(true);
    try {
      const patterns = patternsText
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      await apiRequest('/api/admin/settings', {
        method: 'PUT',
        body: JSON.stringify({
          productionSigningEnabled: productionEnabled,
          tokenExpiryHours: Number(tokenExpiryHours),
          dataRetentionDays: Number(dataRetentionDays),
          agentCodePatterns: patterns,
        }),
      });
      await refreshProfile();
      showToast('Security and system settings updated.', 'success');
      setConfirmEnableOpen(false);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to save settings.', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (productionEnabled && !settings?.productionSigningEnabled) {
      setConfirmEnableOpen(true);
      return;
    }
    persistSettings();
  };

  return (
    <AppShell
      title="Security & System Settings"
      breadcrumb="Admin Portal / Security & System Settings"
    >
      <form onSubmit={handleSubmit} className="max-w-3xl space-y-6">
        {/* Compliance Enablement Gate */}
        <div className="bg-white border border-neutral-200 rounded-xl p-6 space-y-4">
          <div className="flex items-start gap-3">
            <ShieldCheck className="w-5 h-5 text-[#7A1228] shrink-0 mt-0.5" />
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-neutral-900">
                Production Customer Signing Enablement
              </h2>
              <p className="text-xs text-neutral-600 leading-relaxed">
                Defaults to disabled. Enable live customer signing only after Legal, Compliance, and Information Security teams formally approve the signature card workflow and declaration presentation.
              </p>
            </div>
          </div>

          <label className="flex items-center justify-between gap-4 p-4 bg-neutral-50 border border-neutral-200 rounded-lg cursor-pointer">
            <div>
              <span className="block text-sm font-semibold text-neutral-900">
                Enable Live Production Customer Signing
              </span>
              <span className="block text-xs text-neutral-500">
                When disabled, only Synthetic Test Customer workflows are permitted.
              </span>
            </div>
            <input
              type="checkbox"
              checked={productionEnabled}
              onChange={(e) => setProductionEnabled(e.target.checked)}
              className="w-5 h-5 accent-[#7A1228]"
            />
          </label>
        </div>

        {/* Token Expiration & Retention */}
        <div className="bg-white border border-neutral-200 rounded-xl p-6 space-y-4">
          <h2 className="text-sm font-semibold text-neutral-900">
            Cryptographic Token &amp; Retention Policy
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-neutral-700 mb-1.5">
                Signing Link Expiration (Hours)
              </label>
              <input
                type="number"
                min={1}
                max={168}
                value={tokenExpiryHours}
                onChange={(e) => setTokenExpiryHours(Number(e.target.value))}
                className="w-full px-3.5 py-2 text-sm font-mono border border-neutral-300 rounded-lg tabular-nums"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-neutral-700 mb-1.5">
                Data Retention Period (Days)
              </label>
              <input
                type="number"
                min={30}
                max={3650}
                value={dataRetentionDays}
                onChange={(e) => setDataRetentionDays(Number(e.target.value))}
                className="w-full px-3.5 py-2 text-sm font-mono border border-neutral-300 rounded-lg tabular-nums"
              />
            </div>
          </div>
        </div>

        {/* Agent Code Rules */}
        <div className="bg-white border border-neutral-200 rounded-xl p-6 space-y-3">
          <h2 className="text-sm font-semibold text-neutral-900">
            Configurable Agent Code Validation Rules (Regex per line)
          </h2>
          <p className="text-xs text-neutral-500">
            Normalized uppercase agent codes must match at least one active company pattern during registration.
          </p>
          <textarea
            rows={5}
            value={patternsText}
            onChange={(e) => setPatternsText(e.target.value)}
            className="w-full p-3 font-mono text-xs border border-neutral-300 rounded-lg"
          />
        </div>

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={saving}
            className="px-5 py-2.5 text-sm font-semibold text-white bg-[#7A1228] hover:bg-[#610D1F] rounded-lg"
          >
            {saving ? 'Saving Settings...' : 'Save Settings'}
          </button>
        </div>
      </form>

      <ConfirmDialog
        open={confirmEnableOpen}
        title="Enable Production Customer Signing?"
        description="Confirm that Janashakthi Legal, Compliance, and Information Security teams have approved live customer signature collection on the active PDF template."
        confirmLabel="Enable Production Signing"
        loading={saving}
        onConfirm={persistSettings}
        onCancel={() => setConfirmEnableOpen(false)}
      />
    </AppShell>
  );
}
