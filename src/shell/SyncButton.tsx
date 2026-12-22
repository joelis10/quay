import { commands } from "../bindings";
import { useSyncStatus } from "../data/hooks";
import { Icon, Spinner } from "../ui/Icon";

function runSync() {
  void commands.syncNow().catch(() => {});
}

export function SyncButton({ onReconnect }: { onReconnect: () => void }) {
  const { data } = useSyncStatus();
  const phase = data?.phase ?? "idle";

  if (phase === "authFailed") {
    return (
      <button type="button" className="btn sm" onClick={onReconnect}>
        Reconnect
      </button>
    );
  }

  if (phase === "syncing") {
    return (
      <button type="button" className="btn ghost icon sm" title="Syncing" aria-busy="true">
        <Spinner />
      </button>
    );
  }

  if (phase === "error") {
    return (
      <button type="button" className="btn ghost icon sm" title={data?.error ?? "Sync failed"} onClick={runSync}>
        <Icon name="warn" />
      </button>
    );
  }

  return (
    <button type="button" className="btn ghost icon sm" title="Sync now" onClick={runSync}>
      <Icon name="refresh" />
    </button>
  );
}
