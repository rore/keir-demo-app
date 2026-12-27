import type { DatabaseSync } from 'node:sqlite';
import type { StudioAction, StudioState } from './dist/studio/index';

type Awaitable<T> = T | Promise<T>;
type Authorize = () => Awaitable<void>;
type Session = { actor: string; sessionId: string; authorize: Authorize; signal?: AbortSignal };
type Snapshot = { version: number; operationId: string; request: string };
export type Store = {
  read(): Awaitable<Snapshot | null>;
  receipt(id: string): Awaitable<{ request: string } | null | undefined>;
  append(next: Snapshot, authorize: Authorize): Awaitable<boolean>;
};
export function sqliteStore(db: DatabaseSync): Store;
export type Command = { action: StudioAction; version: number; operationId: string; text?: string };
export type Provider = {
  reserveMicros: number;
  maxMicros: number;
  complete(request: { input?: string; signal: AbortSignal; toolResult?: { output: string } }): Promise<{
    text: string;
    calls: { id: string; name: string; arguments: object }[];
    usage: { inputTokens: number; outputTokens: number };
  }>;
};
type Bindings = { manifestBytes: Buffer; artifacts: Record<string, Buffer> };
type Trace = { invocations: { step: string; entrypoint: string }[]; rows: object[] };
export type Host = {
  id: string;
  discover(): { snapshot: string; status: string; entries: object[] };
  semantics(): object;
  isolation(): { initial: object; operations: object[] };
  resolveDefinition(key: { model: string; entrypoint: string }): { dcmBytes: Buffer; pins: object; definitionId: string } | undefined;
  validatePlan?(plan: { programs: object[]; cases: object[] }): void;
  observeCase(input: Bindings & { initial: unknown; actions: object[]; caseDigest: string; signal?: AbortSignal }):
    Promise<Trace & { caseDigest: string; bundleDigest: string }>;
  validateTrace?(trace: Trace & { actions: object[] }): void;
};
export function createAuthoring(options: { host: Host; store: Store; provider: Provider }): {
  read(session: Session): Promise<StudioState>;
  command(session: Session, input: Command): Promise<StudioState>;
  selected(): Promise<(Bindings & { revisionId: string; evidenceId: string; bundleDigest: string }) | null>;
};
