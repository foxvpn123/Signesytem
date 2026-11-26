import { useCallback, useEffect, useState } from 'react';
import { Search } from 'lucide-react';
import { AppShell } from '../../components/AppShell';
import { apiRequest } from '../../lib/api';

interface AuditRow {
  event_id: string;
  actor_uid: string | null;
  actor_role: string;
  action: string;
  target_type: string;
  target_id: string;
  details_json: string | null;
  created_at: string;
}

export function AdminAuditLogsPage() {
  const [events, setEvents] = useState<AuditRow[]>([]);
  const [action, setAction] = useState('');
  const [role, setRole] = useState('all');
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (action.trim()) params.set('action', action.trim());
      if (role !== 'all') params.set('role', role);
      const res = await apiRequest<{ events: AuditRow[] }>(`/api/admin/audit-logs?${params.toString()}`);
      setEvents(res.events);
    } finally {
      setLoading(false);
    }
  }, [action, role]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <AppShell title="Audit Logs" breadcrumb="Admin Portal / Audit Logs">
      <div className="space-y-5">
        <div className="bg-white border border-neutral-200 rounded-xl p-4 flex flex-col sm:flex-row gap-3">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={action}
              onChange={(e) => setAction(e.target.value)}
              placeholder="Filter by action (e.g., SIGNATURE_SUBMITTED, PDF_GENERATED)..."
              className="w-full pl-9 pr-3 py-2 text-sm border border-neutral-300 rounded-lg"
            />
          </div>
          <select
            value={role}
            onChange={(e) => setRole(e.target.value)}
            className="sm:w-48 px-3 py-2 text-sm border border-neutral-300 rounded-lg bg-white"
          >
            <option value="all">All Actor Roles</option>
            <option value="admin">Admin</option>
            <option value="agent">Agent</option>
            <option value="signer">Signer</option>
            <option value="system">System</option>
          </select>
        </div>

        <div className="bg-white border border-neutral-200 rounded-xl overflow-hidden">
          {loading ? (
            <div className="p-6 text-sm text-neutral-500">Loading audit events...</div>
          ) : events.length === 0 ? (
            <div className="p-10 text-center text-sm text-neutral-500">No audit records found.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-neutral-200 bg-neutral-50/70 text-xs font-medium text-neutral-500">
                    <th className="py-3 px-5">Timestamp</th>
                    <th className="py-3 px-4">Role</th>
                    <th className="py-3 px-4">Action</th>
                    <th className="py-3 px-4">Target</th>
                    <th className="py-3 px-5">Metadata</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100 text-xs">
                  {events.map((evt) => (
                    <tr key={evt.event_id} className="hover:bg-neutral-50">
                      <td className="py-3 px-5 font-mono text-neutral-500 tabular-nums whitespace-nowrap">
                        {new Date(evt.created_at).toLocaleString()}
                      </td>
                      <td className="py-3 px-4 font-medium capitalize text-neutral-800">
                        {evt.actor_role}
                      </td>
                      <td className="py-3 px-4 font-mono font-semibold text-neutral-900">
                        {evt.action}
                      </td>
                      <td className="py-3 px-4 font-mono text-neutral-600">
                        {evt.target_type} / {evt.target_id}
                      </td>
                      <td className="py-3 px-5 font-mono text-[11px] text-neutral-500 max-w-md truncate">
                        {evt.details_json || '—'}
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
