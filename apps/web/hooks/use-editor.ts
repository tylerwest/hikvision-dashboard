'use client';

import { useEffect, useReducer } from 'react';

interface DraftState<T> {
  past: T[];
  present: T | undefined;
  future: T[];
}

type DraftAction<T> =
  | { type: 'reset'; value: T | undefined }
  | { type: 'set'; value: T }
  | { type: 'setTransient'; value: T }
  | { type: 'undo' }
  | { type: 'redo' };

function reducer<T>(state: DraftState<T>, action: DraftAction<T>): DraftState<T> {
  switch (action.type) {
    case 'reset':
      return { past: [], present: action.value, future: [] };
    case 'set':
      if (state.present === undefined) return state;
      return {
        past: [...state.past, state.present],
        present: action.value,
        future: [],
      };
    case 'setTransient':
      if (state.present === undefined) return state;
      return { ...state, present: action.value };
    case 'undo': {
      const previous = state.past[state.past.length - 1];
      if (previous === undefined || state.present === undefined) return state;
      return {
        past: state.past.slice(0, -1),
        present: previous,
        future: [state.present, ...state.future],
      };
    }
    case 'redo': {
      const next = state.future[0];
      if (next === undefined || state.present === undefined) return state;
      return {
        past: [...state.past, state.present],
        present: next,
        future: state.future.slice(1),
      };
    }
  }
}

/**
 * Undo/redo draft state for an editor. `resetKey` is the document hash: a new
 * read from the device (or a successful save) resets the history, so a stale
 * draft can never be applied to a document it was not based on.
 */
/**
 * Restore the last device document after a failed write. The draft history is
 * discarded so the operator never retries against a draft the device rejected.
 */
export function useRollbackOnError(reset: () => void, isError: boolean, submittedAt: number): void {
  useEffect(() => {
    if (isError) reset();
    // Only a new failed submission should roll back; re-renders must not.
  }, [isError, submittedAt]);
}

export function useEditorDraft<T>(source: T | undefined, resetKey: string | undefined) {
  const [state, dispatch] = useReducer(reducer<T>, {
    past: [],
    present: source,
    future: [],
  });

  useEffect(() => {
    dispatch({ type: 'reset', value: source });
    // `resetKey` is the document hash; the source object identity can change on
    // every render without meaning the document changed.
  }, [resetKey]);

  return {
    value: state.present,
    set: (value: T) => dispatch({ type: 'set', value }),
    setTransient: (value: T) => dispatch({ type: 'setTransient', value }),
    undo: () => dispatch({ type: 'undo' }),
    redo: () => dispatch({ type: 'redo' }),
    reset: () => dispatch({ type: 'reset', value: source }),
    replace: (value: T | undefined) => dispatch({ type: 'reset', value }),
    canUndo: state.past.length > 0,
    canRedo: state.future.length > 0,
    dirty: state.past.length > 0,
  };
}
