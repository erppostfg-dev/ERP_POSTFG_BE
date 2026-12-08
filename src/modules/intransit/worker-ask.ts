import type { WorkerAnswer, WorkerAsk } from './qc/portals/types';

/*
 * A worker asking the main process to do something it may not do itself (2026-12-03: claim a portal report's ledger
 * row in the database before the robot clicks Request). An answer that does not come within `timeoutMs` is null - the
 * worker then does NOT click.
 */

/** A question without its envelope (type, id). */
export type Ask =
  | { op: 'claim'; entry: Extract<WorkerAsk, { op: 'claim' }>['entry'] }
  | { op: 'update'; key: string; patch: Extract<WorkerAsk, { op: 'update' }>['patch'] }
  | { op: 'login' }
  | { op: 'block'; why: string };

let nextId = 1;
const waiting = new Map<number, (a: WorkerAnswer) => void>();
let listening = false;

const listen = (): void => {
  if (listening) return;
  listening = true;
  process.on('message', (m: unknown) => {
    const a = m as WorkerAnswer | null;
    if (!a || a.type !== 'answer') return;
    const done = waiting.get(a.id);
    waiting.delete(a.id);
    done?.(a);
  });
};

export type AskParent = (q: Ask, timeoutMs: number) => Promise<WorkerAnswer | null>;

export const askParent: AskParent = (q, timeoutMs) =>
  new Promise((resolve) => {
    const send = process.send?.bind(process);
    if (!send) return resolve(null);
    listen();
    const id = nextId++;
    const timer = setTimeout(() => {
      waiting.delete(id);
      resolve(null);
    }, timeoutMs);
    waiting.set(id, (a) => {
      clearTimeout(timer);
      resolve(a);
    });
    send({ ...q, type: 'ask', id } as WorkerAsk);
  });
