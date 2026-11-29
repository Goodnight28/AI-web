import { useEffect } from 'react';
import { api } from '../lib/api';
import { setComputerPending, useStore } from '../lib/store';
import { socket } from '../lib/ws';
import type { Engine, PendingRequest } from '../lib/types';
import { PermissionCard } from './PermissionCard';

const EMPTY: PendingRequest[] = [];
export function ComputerPermissions({ id, cwd, engine }: { id: string; cwd?: string | null; engine: Engine }) {
  const pending = useStore((s) => s.computerPending[id] ?? EMPTY);
  useEffect(() => {
    let active = true;
    const refresh = () => void api.get<{ pending: PendingRequest[] }>(`/api/sessions/${id}/computer`).then((r) => {
      if (active) setComputerPending(id, r.pending);
    }).catch(() => {});
    refresh();
    const unsubscribe = socket.onStatus((connected) => { if (connected) refresh(); });
    return () => { active = false; unsubscribe(); };
  }, [id]);
  return <>{pending.map((req) => <PermissionCard key={req.id} sessionId={id} req={req} cwd={cwd} engine={engine} />)}</>;
}
