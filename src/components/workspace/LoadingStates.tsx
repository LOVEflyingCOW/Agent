export function ViewLoading({ label }: { label: string }) {
  return (
    <div className="view-loading" role="status" aria-live="polite">
      <span />
      <p>{label}</p>
    </div>
  );
}

export function WorkspaceLoading() {
  return (
    <main className="app-state-shell">
      <div className="app-state-card" role="status" aria-live="polite">
        <div className="app-state-mark">
          <span />
          <span />
        </div>
        <div>
          <strong>Loading your workspace</strong>
          <p>Recovering conversations and synchronizing your latest changes.</p>
        </div>
      </div>
    </main>
  );
}
