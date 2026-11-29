import { useEffect, useRef, useState } from 'react';

interface AutosaveEntry { id: string; fingerprint: string; }
interface AutosaveFailure { fingerprint: string; message?: string; }

// Callers keep their own version checks and drafts; only scheduling is shared.
export function useDocumentAutosave(entries: AutosaveEntry[], blocked: boolean, save: (id: string) => Promise<boolean>) {
  const latest = useRef(save); latest.current = save;
  const running = useRef(false), failures = useRef(new Map<string, AutosaveFailure>());
  const [savingId, setSavingId] = useState<string | null>(null), [attempt, setAttempt] = useState(0);
  const signature = JSON.stringify(entries);
  useEffect(() => {
    for (const id of failures.current.keys()) if (!entries.some(entry => entry.id === id)) failures.current.delete(id);
    if (blocked || running.current) return;
    const next = entries.find(entry => failures.current.get(entry.id)?.fingerprint !== entry.fingerprint);
    if (!next) return;
    running.current = true; setSavingId(next.id);
    void (async () => {
      try {
        if (await latest.current(next.id)) failures.current.delete(next.id);
        else failures.current.set(next.id, { fingerprint: next.fingerprint });
      } catch (caught) {
        failures.current.set(next.id, { fingerprint: next.fingerprint, message: caught instanceof Error ? caught.message : String(caught) });
      }
      finally { running.current = false; setSavingId(null); setAttempt(value => value + 1); }
    })();
  }, [signature, blocked, attempt]);
  function currentFailure(entry: AutosaveEntry) {
    const failure = failures.current.get(entry.id);
    return failure?.fingerprint === entry.fingerprint ? failure : undefined;
  }
  return {
    savingId,
    failed: entries.some(currentFailure),
    failure(id: string) {
      const entry = entries.find(value => value.id === id);
      return entry && currentFailure(entry);
    },
    retry(id?: string) {
      if (id === undefined) failures.current.clear();
      else failures.current.delete(id);
      setAttempt(value => value + 1);
    },
  };
}
