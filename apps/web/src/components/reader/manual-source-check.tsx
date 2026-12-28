'use client';

import { canCheckSources, startSourceCheck, useSourceCheck } from '@/lib/source-check';

/** The reader stays mounted. Only the reader's own retry button reloads content. */
export function ManualSourceCheck({ sourceId }: { sourceId: string }) {
  const check = useSourceCheck(sourceId);
  if (!canCheckSources()) return null;
  if (check.status === 'checking' || check.status === 'needs-you') {
    return (
      <p role="status" className="mt-2">
        {check.status === 'checking'
          ? 'Checking the source…'
          : 'Complete the check in the source window, then return here.'}
      </p>
    );
  }
  return (
    <div className="mt-2">
      <p role="status">
        {check.status === 'failed' && check.message}
        {check.status === 'passed' && 'Check complete. Select Try again to resume reading.'}
        {check.status === 'idle' &&
          'Complete the browser check, then select Try again. Your place is saved.'}
      </p>
      <button
        type="button"
        className="mt-2 rounded-lg border border-white/40 px-3 py-2 text-white hover:bg-white/10"
        onClick={() => void startSourceCheck(sourceId, { auto: false })}
      >
        Open source window
      </button>
    </div>
  );
}
