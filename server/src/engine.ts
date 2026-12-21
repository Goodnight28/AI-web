import type { PermissionDecision, RunnerOptions, RunnerState } from './runner.ts';
import type { EffortLevel, PermissionMode } from './state.ts';

export type Engine = 'claude' | 'codex' | 'gemini';

export type UserContent =
  | string
  | Array<{ type: 'text'; text: string } | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }>;

/** What the server needs from a chat process, whatever engine runs it. */
export interface ChatRunner {
  readonly engine: Engine;
  readonly sessionId: string;
  readonly cwd: string;
  state: RunnerState;
  lastActivity: number;
  readonly busy: boolean;
  readonly hasBackgroundWork: boolean;
  readonly hasQueue: boolean;
  send(content: UserContent, uuid?: string): void;
  enqueue(content: UserContent, uuid?: string): void;
  sendQueued(uuid: string): boolean;
  cancelQueued(uuid: string): boolean;
  clearQueue?(): boolean;
  restoreQueue?(items: Array<{ content: UserContent; uuid: string; at?: number }>): void;
  queuedEntries?(): Array<{ content: UserContent; uuid: string; at: number }>;
  interrupt(): Promise<void>;
  respond(requestId: string, d: PermissionDecision): Promise<boolean>;
  setModel(m: string): Promise<void>;
  setEffort(e: EffortLevel): Promise<void>;
  setPermissionMode(m: PermissionMode): Promise<void>;
  setFast(on: boolean): Promise<void>;
  supportedCommands(): Promise<unknown[]>;
  supportedModels(): Promise<unknown[]>;
  planUsage(): Promise<unknown>;
  snapshot(): RunnerState;
  close(): void | Promise<void>;
}

export type RunnerFactory = (o: RunnerOptions) => ChatRunner;
