import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, Plus, Send } from 'lucide-react';
import { AppShell } from '../../components/AppShell';
import { StatusLabel } from '../../components/StatusLabel';
import { apiRequest } from '../../lib/api';

interface AgentDashboardData {
  metrics: {
    total: number;
    pending: number;
    partiallySigned: number;
    collected: number;
    completed: number;
    expired: number;
  };
  recentRequests: Array<{
    request_id: string;
    customer_name: string;
    signature_mode: string;
    status: string;
    is_test_request: number;
    expires_at: string;
    created_at: string;
  }>;
  recentActivity: Array<{
    event_id: string;
    action: string;
    target_type: string;
    target_id: string;
    created_at: string;
  }>;
}

export function AgentDashboardPage() {
  const [data, setData] = useState<AgentDashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    apiRequest<AgentDashboardData>('/api/agent/dashboard')
      .then((res) => {
        setData(res);
        setLoading(false);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : 'Unable to load dashboard.');
        setLoading(false);
      });
  }, []);

  return (
    <AppShell
      title="Agent Dashboard"
      breadcrumb="Agent Portal / Overview"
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
      <div className="space-y-6">
        {error && (
          <div className="p-4 bg-red-50 border border-red-200 rounded-xl text-sm text-[#A61C3C]">
            {error}
          </div>
        )}

        {/* KPI Metrics Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4">
          {[
            { label: 'Total Requests', value: data?.metrics.total ?? 0 },
            { label: 'Pending', value: data?.metrics.pending ?? 0 },
            { label: 'Partially Signed', value: data?.metrics.partiallySigned ?? 0 },
            { label: 'Completed', value: data?.metrics.completed ?? 0 },
            { label: 'Expired', value: data?.metrics.expired ?? 0 },
          ].map((kpi) => (
            <div
              key={kpi.label}
              className="bg-white border border-neutral-200 rounded-xl p-5 space-y-1.5"
            >
              <p className="text-xs font-medium text-neutral-500">{kpi.label}</p>
              {loading ? (
                <div className="h-8 w-16 bg-neutral-100 rounded animate-pulse" />
              ) : (
                <p className="text-2xl font-bold text-neutral-900 tabular-nums">{kpi.value}</p>
              )}
            </div>
          ))}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Recent Signature Requests */}
          <div className="lg:col-span-2 bg-white border border-neutral-200 rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-neutral-200 flex items-center justify-between gap-4">
              <h2 className="text-sm font-semibold text-neutral-900">Recent Signature Requests</h2>
              <Link
                to="/agent/requests"
                className="inline-flex items-center gap-1 text-xs font-medium text-[#7A1228] hover:underline whitespace-nowrap"
              >
                <span>View All</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </Link>
            </div>

            {loading ? (
              <div className="p-5 space-y-3">
                {[1, 2, 3].map((i) => (
                  <div key={i} className="h-10 bg-neutral-100 rounded animate-pulse" />
                ))}
              </div>
            ) : !data || data.recentRequests.length === 0 ? (
              <div className="p-8 text-center space-y-3">
                <p className="text-sm text-neutral-600">No signature requests created yet.</p>
                <Link
                  to="/agent/requests/new"
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-white bg-[#7A1228] hover:bg-[#610D1F] rounded-lg"
                >
                  <Plus className="w-4 h-4" />
                  <span>Send Signature Card</span>
                </Link>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-neutral-200 text-xs font-medium text-neutral-500 bg-neutral-50/60">
                      <th className="py-2.5 px-5">Request ID</th>
                      <th className="py-2.5 px-4">Customer</th>
                      <th className="py-2.5 px-4">Signers</th>
                      <th className="py-2.5 px-4">Status</th>
                      <th className="py-2.5 px-5 text-right">Created</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-neutral-100 text-sm">
                    {data.recentRequests.map((req) => (
                      <tr key={req.request_id} className="hover:bg-neutral-50 transition-colors">
                        <td className="py-3 px-5 font-mono text-xs tabular-nums">
                          <Link
                            to={`/agent/requests/${req.request_id}`}
                            className="font-medium text-[#7A1228] hover:underline"
                          >
                            {req.request_id}
                          </Link>
                        </td>
                        <td className="py-3 px-4 font-medium text-neutral-900">
                          {req.customer_name}
                          {req.is_test_request === 1 && (
                            <span className="ml-2 text-xs font-normal text-amber-700">· Test</span>
                          )}
                        </td>
                        <td className="py-3 px-4 text-xs text-neutral-600">
                          {req.signature_mode === 'principal_and_spouse'
                            ? 'Principal + Spouse'
                            : 'Principal Only'}
                        </td>
                        <td className="py-3 px-4">
                          <StatusLabel status={req.status} />
                        </td>
                        <td className="py-3 px-5 text-right text-xs text-neutral-500 tabular-nums">
                          {new Date(req.created_at).toLocaleDateString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Recent Activity */}
          <div className="bg-white border border-neutral-200 rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-neutral-200">
              <h2 className="text-sm font-semibold text-neutral-900">Recent Activity</h2>
            </div>
            {loading ? (
              <div className="p-5 space-y-3">
                {[1, 2, 3].map((i) => (
                  <div key={i} className="h-9 bg-neutral-100 rounded animate-pulse" />
                ))}
              </div>
            ) : !data || data.recentActivity.length === 0 ? (
              <div className="p-6 text-sm text-neutral-500">No recent activity recorded.</div>
            ) : (
              <ul className="divide-y divide-neutral-100">
                {data.recentActivity.map((evt) => (
                  <li key={evt.event_id} className="px-5 py-3 text-xs space-y-0.5">
                    <p className="font-medium text-neutral-900">
                      {evt.action.replace(/_/g, ' ')}
                    </p>
                    <p className="text-neutral-500 font-mono tabular-nums">
                      {evt.target_id} · {new Date(evt.created_at).toLocaleString()}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    </AppShell>
  );
}
