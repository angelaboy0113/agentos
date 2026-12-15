// The runner can replace an unsent display event. The server only merges
// presentations: every accepted event is still committed under its own lease.
const displayKeys = new Set(['type', 'phase', 'elapsedSeconds', 'executionEngine', 'activity', 'message']);
const identity = new Set(['runnerId', 'leaseId']);
const envelope = new Set([...identity, 'id', 'at']);

function displayShape(event, extraKeys) {
  return event?.type === 'progress'
    && ['codex_working', 'tool_activity'].includes(event.phase)
    && Object.keys(event).every(key => displayKeys.has(key) || extraKeys?.has(key) === true);
}

export const isDisplayProgress = event => displayShape(event);
export const isStoredDisplay = event => displayShape(event, envelope);
export const compactProgressVersion = 'compact-v1';
export function canAcknowledgeProgress(event) {
  if (event?.type === 'heartbeat') return Object.keys(event).every(k => k === 'type' || identity.has(k));
  return displayShape(event, identity);
}
