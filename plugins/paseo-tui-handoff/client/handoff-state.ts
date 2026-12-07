const terminalToAgent = new Map<string, string>();
const listeners = new Set<() => void>();

export function setTerminalHandoff(terminalId: string, agentId: string): void {
  if (terminalToAgent.get(terminalId) === agentId) return;
  terminalToAgent.set(terminalId, agentId);
  for (const listener of listeners) listener();
}

export function clearTerminalHandoff(terminalId: string): void {
  if (!terminalToAgent.delete(terminalId)) return;
  for (const listener of listeners) listener();
}

export function getAgentForTerminal(terminalId: string): string | undefined {
  return terminalToAgent.get(terminalId);
}

export function resetAllTerminalHandoffs(): void {
  terminalToAgent.clear();
  listeners.clear();
}

export function subscribeTerminalHandoffs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
