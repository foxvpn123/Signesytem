import { useCallback, useEffect, useState } from 'react';
import { doc, serverTimestamp, updateDoc } from 'firebase/firestore';
import { Search, X } from 'lucide-react';
import { AppShell } from '../../components/AppShell';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { StatusLabel } from '../../components/StatusLabel';
import { useToast } from '../../components/ToastProvider';
import { apiRequest } from '../../lib/api';
import { db } from '../../lib/firebase';

interface AgentRow {
  uid: string;
  full_name: string;
  agent_code: string;
  email: string;
  mobile: string;
  status: 'pending_approval' | 'active' | 'rejected' | 'suspended';
  request_count: number;
  created_at: string;
  rejection_reason?: string | null;
}

interface AgentRequestHistory {
  request_id: string;
  customer_name: string;
  signature_mode: string;
  status: string;
  created_at: string;
}

export function AdminAgentsPage({ pendingOnly = false }: { pendingOnly?: boolean }) {
  const { showToast } = useToast();
  const [agents, setAgents] = useState<AgentRow[]>([]);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState(pendingOnly ? 'pending_approval' : 'all');
  const [loading, setLoading] = useState(true);

  const [selectedAgent, setSelectedAgent] = useState<AgentRow | null>(null);
  const [agentHistory, setAgentHistory] = useState<AgentRequestHistory[]>([]);
  const [actionTarget, setActionTarget] = useState<{
    agent: AgentRow;
    nextStatus: 'active' | 'rejected' | 'suspended';
  } | null>(null);
  const [rejectionReason, setRejectionReason] = useState('');
  const [processing, setProcessing] = useState(false);

  useEffect(() => {
    setStatusFilter(pendingOnly ? 'pending_approval' : 'all');
  }, [pendingOnly]);

  const loadAgents = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (search.trim()) params.set('search', search.trim());
      if (statusFilter !== 'all') params.set('status', statusFilter);
      const res = await apiRequest<{ agents: AgentRow[] }>(`/api/admin/agents?${params.toString()}`);
      setAgents(res.agents);
    } finally {
      setLoading(false);
    }
  }, [search, statusFilter]);

  useEffect(() => {
    loadAgents();
  }, [loadAgents]);

  const openDetails = async (agent: AgentRow) => {
    setSelectedAgent(agent);
    const res = await apiRequest<{ requests: AgentRequestHistory[] }>(
      `/api/admin/agents/${agent.uid}/requests`
    );
    setAgentHistory(res.requests);
  };

  const executeStatusChange = async () => {
    if (!actionTarget) return;
    setProcessing(true);
    try {
      await apiRequest(`/api/admin/agents/${actionTarget.agent.uid}/status`, {
        method: 'POST',
        body: JSON.stringify({
          status: actionTarget.nextStatus,
          rejectionReason: actionTarget.nextStatus === 'rejected' ? rejectionReason : undefined,
        }),
      });

      // Mirror status update in Firestore if docs exist
      try {
        await updateDoc(doc(db, 'agents', actionTarget.agent.uid), {
          status: actionTarget.nextStatus,
          updatedAt: serverTimestamp(),
        });
        await updateDoc(doc(db, 'users', actionTarget.agent.uid), {
          status: actionTarget.nextStatus,
          updatedAt: serverTimestamp(),
        });
      } catch {
        // Non-blocking if agent registered before Firestore mirror
      }

      showToast(
        `Agent ${actionTarget.agent.agent_code} updated to ${actionTarget.nextStatus}.`,
        'success'
      );
      setActionTarget(null);
      setRejectionReason('');
      await loadAgents();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Status update failed.', 'error');
    } finally {
      setProcessing(false);
    }
  };

  return (
    <AppShell
      title={pendingOnly ? 'Pending Agent Approvals' : 'Agent Management'}
      breadcrumb={`Admin Portal / ${pendingOnly ? 'Agent Approvals' : 'Agent Management'}`}
    >
      <div className="space-y-5">
        <div className="bg-white border border-neutral-200 rounded-xl p-4 flex flex-col sm:flex-row gap-3">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search by agent code (e.g. AGL/L), name, or email..."
              className="w-full pl-9 pr-3 py-2 text-sm border border-neutral-300 rounded-lg"
            />
          </div>
          {!pendingOnly && (
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="sm:w-52 px-3 py-2 text-sm border border-neutral-300 rounded-lg bg-white"
            >
              <option value="all">All Account States</option>
              <option value="pending_approval">Pending Approval</option>
              <option value="active">Active</option>
              <option value="suspended">Suspended</option>
              <option value="rejected">Rejected</option>
            </select>
          )}
        </div>

        <div className="bg-white border border-neutral-200 rounded-xl overflow-hidden">
          {loading ? (
            <div className="p-6 space-y-3">
              {[1, 2, 3].map((i) => (
                <div key={i} className="h-10 bg-neutral-100 rounded animate-pulse" />
              ))}
            </div>
          ) : agents.length === 0 ? (
            <div className="p-10 text-center text-sm text-neutral-500">
              No agents found matching your criteria.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-neutral-200 bg-neutral-50/70 text-xs font-medium text-neutral-500">
                    <th className="py-3 px-5">Agent Code</th>
                    <th className="py-3 px-4">Full Name</th>
                    <th className="py-3 px-4">Contact</th>
                    <th className="py-3 px-4">Status</th>
                    <th className="py-3 px-4 text-right">Requests</th>
                    <th className="py-3 px-5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100 text-sm">
                  {agents.map((agent) => (
                    <tr key={agent.uid} className="hover:bg-neutral-50">
                      <td className="py-3 px-5 font-mono text-xs font-semibold text-neutral-900">
                        {agent.agent_code}
                      </td>
                      <td className="py-3 px-4 font-medium text-neutral-900">{agent.full_name}</td>
                      <td className="py-3 px-4 text-xs text-neutral-600">
                        <div>{agent.email}</div>
                        <div className="text-neutral-400">{agent.mobile}</div>
                      </td>
                      <td className="py-3 px-4">
                        <StatusLabel status={agent.status} />
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-xs tabular-nums">
                        {agent.request_count}
                      </td>
                      <td className="py-3 px-5 text-right space-x-2 whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => openDetails(agent)}
                          className="text-xs font-medium text-neutral-700 hover:underline"
                        >
                          Details
                        </button>
                        {agent.status === 'pending_approval' && (
                          <>
                            <button
                              type="button"
                              onClick={() => setActionTarget({ agent, nextStatus: 'active' })}
                              className="text-xs font-semibold text-emerald-700 hover:underline"
                            >
                              Approve
                            </button>
                            <button
                              type="button"
                              onClick={() => setActionTarget({ agent, nextStatus: 'rejected' })}
                              className="text-xs font-semibold text-[#A61C3C] hover:underline"
                            >
                              Reject
                            </button>
                          </>
                        )}
                        {agent.status === 'active' && (
                          <button
                            type="button"
                            onClick={() => setActionTarget({ agent, nextStatus: 'suspended' })}
                            className="text-xs font-semibold text-[#A61C3C] hover:underline"
                          >
                            Suspend
                          </button>
                        )}
                        {(agent.status === 'suspended' || agent.status === 'rejected') && (
                          <button
                            type="button"
                            onClick={() => setActionTarget({ agent, nextStatus: 'active' })}
                            className="text-xs font-semibold text-emerald-700 hover:underline"
                          >
                            Reactivate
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

      {/* Registration Details & Request History Drawer */}
      {selectedAgent && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/40">
          <div className="w-full max-w-lg bg-white h-full overflow-y-auto p-6 space-y-6 border-l border-neutral-200">
            <div className="flex items-center justify-between border-b border-neutral-200 pb-4">
              <div>
                <p className="text-xs font-mono text-[#7A1228]">{selectedAgent.agent_code}</p>
                <h3 className="text-base font-bold text-neutral-900">{selectedAgent.full_name}</h3>
              </div>
              <button
                type="button"
                onClick={() => setSelectedAgent(null)}
                className="p-1.5 text-neutral-500 hover:text-neutral-900"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-2 text-sm">
              <div className="flex justify-between">
                <span className="text-neutral-500">Email</span>
                <span className="font-medium text-neutral-900">{selectedAgent.email}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-neutral-500">Mobile</span>
                <span className="font-medium text-neutral-900">{selectedAgent.mobile}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-neutral-500">Status</span>
                <StatusLabel status={selectedAgent.status} />
              </div>
              <div className="flex justify-between">
                <span className="text-neutral-500">Registered</span>
                <span className="tabular-nums text-neutral-900">
                  {new Date(selectedAgent.created_at).toLocaleString()}
                </span>
              </div>
            </div>

            <div className="space-y-3 pt-4 border-t border-neutral-200">
              <h4 className="text-sm font-semibold text-neutral-900">Agent Signature Request History</h4>
              {agentHistory.length === 0 ? (
                <p className="text-xs text-neutral-500">No requests created by this agent.</p>
              ) : (
                <div className="divide-y divide-neutral-100 border border-neutral-200 rounded-lg">
                  {agentHistory.map((r) => (
                    <div key={r.request_id} className="p-3 flex items-center justify-between text-xs">
                      <div>
                        <p className="font-medium text-neutral-900">{r.customer_name}</p>
                        <p className="font-mono text-neutral-500">{r.request_id}</p>
                      </div>
                      <StatusLabel status={r.status} />
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {actionTarget && actionTarget.nextStatus === 'rejected' ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/45">
          <div className="max-w-md w-full bg-white border border-neutral-200 rounded-xl p-6 space-y-4">
            <h3 className="text-base font-semibold text-neutral-900">
              Reject Agent ({actionTarget.agent.agent_code})
            </h3>
            <textarea
              rows={3}
              value={rejectionReason}
              onChange={(e) => setRejectionReason(e.target.value)}
              placeholder="Optional rejection reason..."
              className="w-full p-3 text-sm border border-neutral-300 rounded-lg"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setActionTarget(null)}
                className="px-4 py-2 text-sm border border-neutral-300 rounded-lg"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={processing}
                onClick={executeStatusChange}
                className="px-4 py-2 text-sm font-medium text-white bg-[#A61C3C] rounded-lg"
              >
                {processing ? 'Rejecting...' : 'Confirm Rejection'}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <ConfirmDialog
          open={Boolean(actionTarget)}
          title={`Confirm Agent ${actionTarget?.nextStatus === 'active' ? 'Activation' : 'Suspension'}`}
          description={`Change account status for ${actionTarget?.agent.full_name} (${actionTarget?.agent.agent_code}) to ${actionTarget?.nextStatus}?`}
          confirmLabel={actionTarget?.nextStatus === 'active' ? 'Approve / Activate' : 'Suspend Agent'}
          destructive={actionTarget?.nextStatus === 'suspended'}
          loading={processing}
          onConfirm={executeStatusChange}
          onCancel={() => setActionTarget(null)}
        />
      )}
    </AppShell>
  );
}
