'use client';

export interface EditorToolbarProps {
  canUndo: boolean;
  canRedo: boolean;
  canSave: boolean;
  saving: boolean;
  dirty: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onSave: () => void;
  onReset: () => void;
  saveLabel?: string;
}

export function EditorToolbar({
  canUndo,
  canRedo,
  canSave,
  saving,
  dirty,
  onUndo,
  onRedo,
  onSave,
  onReset,
  saveLabel = 'Save changes',
}: EditorToolbarProps) {
  return (
    <div className="editor-toolbar">
      <div className="editor-toolbar-group">
        <button className="button subtle" type="button" onClick={onUndo} disabled={!canUndo}>
          Undo
        </button>
        <button className="button subtle" type="button" onClick={onRedo} disabled={!canRedo}>
          Redo
        </button>
        <button className="button subtle" type="button" onClick={onReset} disabled={!dirty}>
          Reset
        </button>
      </div>
      <div className="editor-toolbar-group">
        <span className="muted small">{dirty ? 'Unsaved changes' : 'No changes'}</span>
        <button className="button primary" type="button" onClick={onSave} disabled={!canSave}>
          {saving ? 'Saving…' : saveLabel}
        </button>
      </div>
    </div>
  );
}

export function EditorStatus({ error, message }: { error: unknown; message?: string | null }) {
  if (error) {
    const text = error instanceof Error ? error.message : 'The write failed.';
    return (
      <p className="form-error" role="alert">
        {text}
      </p>
    );
  }
  if (message) return <p className="form-status">{message}</p>;
  return null;
}
