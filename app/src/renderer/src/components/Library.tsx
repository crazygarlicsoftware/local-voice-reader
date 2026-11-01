import type { RecentDoc } from '../lib/recents'

/** Sidebar for starting, opening, and switching between documents. */
export function Library({
  docs,
  activeId,
  composing,
  collapsed,
  onToggleCollapsed,
  onNew,
  onOpenFile,
  onSelect,
  onRemove
}: {
  docs: RecentDoc[]
  activeId: string | null
  composing: boolean
  collapsed: boolean
  onToggleCollapsed: () => void
  onNew: () => void
  onOpenFile: () => void
  onSelect: (doc: RecentDoc) => void
  onRemove: (doc: RecentDoc) => void
}): React.JSX.Element {
  if (collapsed) {
    return (
      <aside className="library collapsed">
        <button className="icon" onClick={onToggleCollapsed} title="Show documents">
          »
        </button>
        <button className="icon" onClick={onNew} title="New document (⌘N)">
          +
        </button>
        <button className="icon" onClick={onOpenFile} title="Open a .md or .txt file (⌘O)">
          ↥
        </button>
      </aside>
    )
  }

  return (
    <aside className="library">
      <div className="library-head">
        <span>Documents</span>
        <button className="icon" onClick={onToggleCollapsed} title="Hide documents">
          «
        </button>
      </div>
      <div className="library-actions">
        <button className={composing ? 'active' : ''} onClick={onNew} title="Paste text (⌘N)">
          + New
        </button>
        <button onClick={onOpenFile} title="Open a .md or .txt file (⌘O)">
          Open…
        </button>
      </div>
      <ul className="library-list">
        {docs.length === 0 && <li className="library-empty">Documents you open appear here.</li>}
        {docs.map((doc) => (
          <li key={doc.id} className={!composing && doc.id === activeId ? 'active' : ''}>
            <button
              className="library-item"
              onClick={(e) => {
                // Keep Space for play/pause instead of re-clicking this item.
                e.currentTarget.blur()
                onSelect(doc)
              }}
              title={doc.path ?? doc.name}
            >
              <span className="library-name">{doc.name}</span>
              <span className="library-kind">{doc.path ? 'file' : 'pasted'}</span>
            </button>
            <button
              className="icon library-remove"
              onClick={() => onRemove(doc)}
              title="Remove from list"
            >
              ✕
            </button>
          </li>
        ))}
      </ul>
    </aside>
  )
}
