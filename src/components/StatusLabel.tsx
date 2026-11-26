import { CheckCircle2, Clock, FileCheck2, ShieldAlert, XCircle } from 'lucide-react';

const STATUS_MAP: Record<
  string,
  { label: string; colorClass: string; Icon: typeof Clock }
> = {
  pending: { label: 'Pending', colorClass: 'text-amber-700', Icon: Clock },
  pending_approval: { label: 'Pending Approval', colorClass: 'text-amber-700', Icon: Clock },
  partially_signed: { label: 'Partially Signed', colorClass: 'text-sky-700', Icon: Clock },
  signatures_collected: { label: 'Signatures Collected', colorClass: 'text-emerald-700', Icon: FileCheck2 },
  ready_for_review: { label: 'Ready for Review', colorClass: 'text-[#7A1228]', Icon: FileCheck2 },
  completed: { label: 'Completed', colorClass: 'text-emerald-800', Icon: CheckCircle2 },
  active: { label: 'Active', colorClass: 'text-emerald-700', Icon: CheckCircle2 },
  signed: { label: 'Signed', colorClass: 'text-emerald-700', Icon: CheckCircle2 },
  expired: { label: 'Expired', colorClass: 'text-neutral-500', Icon: XCircle },
  revoked: { label: 'Revoked', colorClass: 'text-[#A61C3C]', Icon: ShieldAlert },
  rejected: { label: 'Rejected', colorClass: 'text-[#A61C3C]', Icon: XCircle },
  suspended: { label: 'Suspended', colorClass: 'text-[#A61C3C]', Icon: ShieldAlert },
};

export function StatusLabel({ status }: { status: string }) {
  const entry = STATUS_MAP[status] || {
    label: status.replace(/_/g, ' '),
    colorClass: 'text-neutral-700',
    Icon: Clock,
  };
  const { Icon } = entry;
  return (
    <span className={`inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap ${entry.colorClass}`}>
      <Icon className="w-3.5 h-3.5 shrink-0" />
      <span>{entry.label}</span>
    </span>
  );
}
