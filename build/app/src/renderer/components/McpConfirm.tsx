import { useEffect, useState } from 'react';
import type { McpConfirmRequest } from '../../shared/api';
import { call, on } from '../lib/api';

const TOOL_LABEL: Record<string, string> = {
  scale_workload: 'Scale',
  restart_workload: 'Restart',
  set_image: 'Set image',
  cordon_node: 'Cordon / uncordon',
  trigger_cronjob: 'Run CronJob',
  apply_manifest: 'Apply manifest',
};

/** Approval dialog for writes requested through the MCP write endpoint. Always mounted; shows the oldest pending request. */
export function McpConfirm() {
  const [queue, setQueue] = useState<McpConfirmRequest[]>([]);
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    call('mcp:pending')
      .then((l) => setQueue(l))
      .catch(() => undefined);
    return on('mcp:confirm', (e) => {
      if (e.state === 'pending') setQueue((q) => (q.some((x) => x.id === e.request.id) ? q : [...q, e.request]));
      else setQueue((q) => q.filter((x) => x.id !== e.id));
    });
  }, []);

  useEffect(() => {
    if (!queue.length) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [queue.length]);

  const req = queue[0];
  if (!req) return null;
  const left = Math.max(0, Math.round((req.expiresAt - now) / 1000));
  const answer = async (approved: boolean) => {
    setBusy(true);
    try {
      await call('mcp:answer', req.id, approved);
    } finally {
      setQueue((q) => q.filter((x) => x.id !== req.id));
      setBusy(false);
    }
  };
  return (
    <div className="modal-backdrop" data-testid="mcp-confirm">
      <div className="modal" role="alertdialog" aria-modal="true" aria-labelledby="mcp-confirm-title">
        <div className="modal-header">
          <h2 id="mcp-confirm-title">An AI tool wants to change the cluster</h2>
        </div>
        <div className="modal-body">
          <p>
            <span className="tag">{TOOL_LABEL[req.tool] ?? req.tool}</span> <b data-testid="mcp-confirm-summary">{req.summary}</b>
          </p>
          {req.reason && (
            <p>
              <span className="muted">Reason given:</span> {req.reason}
            </p>
          )}
          <pre className="pre mcp-confirm-details" data-testid="mcp-confirm-details">
            {req.details}
          </pre>
          <p className="muted">
            The server-side dry run passed. This request came through the MCP write endpoint; approve it only if you asked for it. Denied automatically in {left}s.
            {queue.length > 1 ? ` ${queue.length - 1} more waiting.` : ''}
          </p>
        </div>
        <div className="modal-footer">
          <button className="btn" onClick={() => void answer(false)} disabled={busy} data-testid="mcp-deny" autoFocus>
            Deny
          </button>
          <button className="btn btn-primary" onClick={() => void answer(true)} disabled={busy} data-testid="mcp-approve">
            Approve
          </button>
        </div>
      </div>
    </div>
  );
}
