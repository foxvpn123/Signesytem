import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Sliders, Users } from 'lucide-react';
import { AppShell } from '../../components/AppShell';
import { apiRequest } from '../../lib/api';

interface AdminOverviewData {
  metrics: {
    totalAgents: number;
    activeAgents: number;
    pendingApprovals: number;
    totalRequests: number;
    pendingSignatures: number;
    signaturesCollected: number;
    completedRequests: number;
    expiredRequests: number;
  };
  dailyActivity: Array<{ day: string; count: number }>;
  monthlyActivity: Array<{ month: string; count: number }>;
}

export function AdminDashboardPage() {
  const [data, setData] = useState<AdminOverviewData | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    apiRequest<AdminOverviewData>('/api/admin/overview')
      .then((res) => {
        setData(res);
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, []);

  const kpis = [
    { label: 'Total Registered Agents', value: data?.metrics.totalAgents ?? 0 },
    { label: 'Active Agents', value: data?.metrics.activeAgents ?? 0 },
    { label: 'Pending Agent Approvals', value: data?.metrics.pendingApprovals ?? 0 },
    { label: 'Total Signature Requests', value: data?.metrics.totalRequests ?? 0 },
    { label: 'Pending Signatures', value: data?.metrics.pendingSignatures ?? 0 },
    { label: 'Signatures Collected', value: data?.metrics.signaturesCollected ?? 0 },
    { label: 'Completed Requests', value: data?.metrics.completedRequests ?? 0 },
    { label: 'Expired Requests', value: data?.metrics.expiredRequests ?? 0 },
  ];

  const maxDaily = Math.max(1, ...(data?.dailyActivity.map((d) => d.count) || [1]));

  return (
    <AppShell
      title="Administration Overview"
      breadcrumb="Admin Portal / Overview"
      primaryAction={
        <div className="flex items-center gap-2">
          <Link
            to="/admin/approvals"
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-neutral-700 bg-white border border-neutral-300 hover:bg-neutral-50 rounded-lg whitespace-nowrap"
          >
            <Users className="w-3.5 h-3.5" />
            <span>Approvals ({data?.metrics.pendingApprovals ?? 0})</span>
          </Link>
          <Link
            to="/admin/templates/calibrate"
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-[#7A1228] hover:bg-[#610D1F] rounded-lg whitespace-nowrap"
          >
            <Sliders className="w-3.5 h-3.5" />
            <span>Template Calibration</span>
          </Link>
        </div>
      }
    >
      <div className="space-y-6">
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
          {kpis.map((kpi) => (
            <div key={kpi.label} className="bg-white border border-neutral-200 rounded-xl p-5 space-y-1.5">
              <p className="text-xs font-medium text-neutral-500">{kpi.label}</p>
              {loading ? (
                <div className="h-8 w-14 bg-neutral-100 rounded animate-pulse" />
              ) : (
                <p className="text-2xl font-bold text-neutral-900 tabular-nums">{kpi.value}</p>
              )}
            </div>
          ))}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Daily Activity */}
          <div className="bg-white border border-neutral-200 rounded-xl p-5 space-y-4">
            <h2 className="text-sm font-semibold text-neutral-900">Daily Signature Request Activity</h2>
            {!data || data.dailyActivity.length === 0 ? (
              <p className="text-sm text-neutral-500 py-4">No daily activity recorded yet.</p>
            ) : (
              <div className="space-y-2.5">
                {data.dailyActivity.map((item) => (
                  <div key={item.day} className="flex items-center gap-3 text-xs">
                    <span className="w-24 font-mono text-neutral-600 tabular-nums shrink-0">{item.day}</span>
                    <div className="flex-1 h-5 bg-neutral-100 rounded overflow-hidden">
                      <div
                        className="h-full bg-[#7A1228] rounded"
                        style={{ width: `${Math.max(4, Math.round((item.count / maxDaily) * 100))}%` }}
                      />
                    </div>
                    <span className="w-8 text-right font-mono font-semibold text-neutral-900 tabular-nums">
                      {item.count}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Monthly Activity */}
          <div className="bg-white border border-neutral-200 rounded-xl p-5 space-y-4">
            <h2 className="text-sm font-semibold text-neutral-900">Monthly Signature Request Volume</h2>
            {!data || data.monthlyActivity.length === 0 ? (
              <p className="text-sm text-neutral-500 py-4">No monthly activity recorded yet.</p>
            ) : (
              <div className="divide-y divide-neutral-100">
                {data.monthlyActivity.map((item) => (
                  <div key={item.month} className="py-3 flex items-center justify-between text-sm">
                    <span className="font-mono text-neutral-700 tabular-nums">{item.month}</span>
                    <span className="font-semibold text-neutral-900 tabular-nums">
                      {item.count} requests
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </AppShell>
  );
}
