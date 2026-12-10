import type { ComputerBinding, ComputerSelection, ComputerTarget } from '../../../server/src/computer/protocol.ts';

export type { ComputerSelection, ComputerTarget };
export function usesComputerFiles(computer?: ComputerBinding | ComputerSelection): boolean {
  return Boolean(computer && computer.workspace !== 'vps');
}
export function computerSelection(binding: ComputerBinding): ComputerSelection {
  const targets = binding.targets?.length ? binding.targets : [{ computerId: binding.computerId, rootId: binding.rootId, cwd: binding.cwd, mcpIds: binding.mcpIds }];
  return { workspace: binding.workspace, targets: targets.map(({ computerId, rootId, cwd, mcpIds }) => ({ computerId, rootId, cwd, mcpIds: [...mcpIds] })), primaryComputerId: binding.computerId, fileComputerId: binding.fileComputerId ?? binding.computerId };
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
