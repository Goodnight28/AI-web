import type { ComputerBinding, ComputerInfo, ComputerSelection, ComputerTarget } from '../../../server/src/computer/protocol.ts';

export type { ComputerSelection, ComputerTarget };
export function usesComputerFiles(computer?: ComputerBinding | ComputerSelection): boolean {
  return Boolean(computer && computer.workspace !== 'vps');
}
export function computerSelection(binding: ComputerBinding): ComputerSelection {
  const targets = (binding.targets?.length ? binding.targets : [binding]).map(({ computerId, rootId, cwd, mcpIds, access }) => ({
    computerId, rootId, cwd, mcpIds: [...mcpIds], ...(access ? { access } : {}),
  }));
  return { workspace: binding.workspace, targets, primaryComputerId: binding.computerId, fileComputerId: binding.fileComputerId ?? binding.computerId };
}

export function withMacAccess(target: ComputerTarget, computer: ComputerInfo, access: ComputerTarget['access']): ComputerTarget {
  if (!access) return { computerId: target.computerId, rootId: '', cwd: '', mcpIds: target.mcpIds };
  if (computer.id !== target.computerId || !computer.hybridWorkspace || !computer.online ||
      computer.disabled || (access === 'commands' && !computer.commands)) return target;
  if (target.rootId) return { ...target, access };
  const root = computer.roots[0];
  return root ? { ...target, access, rootId: root.id, cwd: root.path } : target;
}

export function canTransfer(target: ComputerTarget, computer?: ComputerInfo, direction: 'to_vps' | 'to_mac' = 'to_vps'): boolean {
  const allowed = (target.access === 'read' && direction === 'to_vps') || target.access === 'write' || target.access === 'commands';
  return Boolean(allowed && target.cwd && computer?.id === target.computerId && computer.online &&
    !computer.disabled && computer.hybridWorkspace && computer.roots.some((root) => root.id === target.rootId));
}

/** An empty existing grant revokes all access, but a new Mac needs a folder or MCP. */
export function needsMacGrant(selection?: ComputerSelection, previous?: ComputerSelection): boolean {
  return selection?.workspace === 'vps' && selection.targets.some((target) =>
    !target.access && !target.mcpIds.length && !previous?.targets.some((old) => old.computerId === target.computerId));
}
export function defaultTarget(selection: ComputerSelection | undefined): ComputerTarget | undefined {
  return selection?.targets.find((target) => target.computerId === selection.primaryComputerId);
}
export function withoutComputer(selection: ComputerSelection, computerId: string): ComputerSelection | undefined {
  const targets = selection.targets.filter((target) => target.computerId !== computerId);
  if (!targets.length) return undefined;
  const primaryComputerId = selection.primaryComputerId === computerId ? targets[0].computerId : selection.primaryComputerId;
  const fileComputerId = selection.fileComputerId === computerId ? primaryComputerId : selection.fileComputerId;
  return { ...selection, targets, primaryComputerId, fileComputerId };
}
