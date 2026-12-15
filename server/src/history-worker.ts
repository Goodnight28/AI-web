import { Worker, parentPort, MessageChannel, type MessagePort, isMainThread } from 'node:worker_threads';
import { searchHistory, type HistorySource, type SearchPosition } from './history-search.ts';

type Page = ReturnType<typeof searchHistory>;
interface Request {
  sources: HistorySource[];
  query: string | null;
  position: SearchPosition;
  whole: boolean;
  cancelled: Int32Array;
  port: MessagePort;
}

if (!isMainThread) {
  parentPort!.on('message', ({ sources, query, position, whole, cancelled, port }: Request) => {
    try {
      const signal = { get aborted() { return Boolean(Atomics.load(cancelled, 0)); } };
      if (!signal.aborted) port.postMessage(searchHistory(sources, query, signal, position, whole));
    } finally { port.close(); }
  });
}

let worker: Worker | undefined;

export function searchLocal(sources: HistorySource[], query: string | null, signal: AbortSignal, position: SearchPosition, whole: boolean) {
  if (signal.aborted) return;
  if (!worker) {
    const current = new Worker(new URL(import.meta.url));
    current.on('error', error => console.error('History search worker:', error.message));
    current.once('exit', () => { if (worker === current) worker = undefined; });
    current.unref();
    worker = current;
  }
  const { port1, port2 } = new MessageChannel();
  const cancelled = new Int32Array(new SharedArrayBuffer(4));
  worker.postMessage({ sources, query, position, whole, cancelled, port: port2 } satisfies Request, [port2]);
  return new Promise<Page | undefined>((resolve, reject) => {
    const cancel = () => {
      Atomics.store(cancelled, 0, 1);
      port1.close();
      resolve(undefined);
    };
    signal.addEventListener('abort', cancel, { once: true });
    port1.once('message', resolve);
    port1.once('close', () => {
      signal.removeEventListener('abort', cancel);
      reject(new Error('Поиск прерван. Повторите запрос.'));
    });
  });
}
