/** Логи анализа: префикс `[asw]` для фильтра в терминале; при активном буфере — дублирование в массив для фронта. */

import { AsyncLocalStorage } from "node:async_hooks";

type LogBuffer = { lines: string[]; live?: (line: string) => void };

const requestLogs = new AsyncLocalStorage<LogBuffer>();

/** Выполняет `fn`, складывая строки в `lines` и опционально вызывая `live` на каждой строке (SSE). */
export function collectLogsDuring<T>(
  lines: string[],
  fn: () => Promise<T>,
  live?: (line: string) => void,
): Promise<T> {
  return requestLogs.run({ lines, live }, fn);
}

function stamp(): string {
  return new Date().toISOString();
}

function bufferLine(line: string): void {
  const b = requestLogs.getStore();
  if (b) {
    b.lines.push(line);
    try {
      b.live?.(line);
    } catch {
      /* клиент закрыл SSE */
    }
  }
}

export function analyzeLog(step: string, detail?: string | Record<string, unknown>): void {
  const head = `[asw ${stamp()}] ${step}`;
  if (detail === undefined) {
    bufferLine(head);
    console.log(head);
    return;
  }
  if (typeof detail === "string") {
    const line = `${head} | ${detail}`;
    bufferLine(line);
    console.log(line);
    return;
  }
  const line = `${head} ${JSON.stringify(detail)}`;
  bufferLine(line);
  console.log(head, detail);
}

export function analyzeWarn(step: string, detail?: string | Record<string, unknown>): void {
  const head = `[asw ${stamp()}] WARN ${step}`;
  if (detail === undefined) {
    bufferLine(head);
    console.warn(head);
    return;
  }
  if (typeof detail === "string") {
    const line = `${head} | ${detail}`;
    bufferLine(line);
    console.warn(line);
    return;
  }
  const line = `${head} ${JSON.stringify(detail)}`;
  bufferLine(line);
  console.warn(head, detail);
}

export function analyzeError(context: string, err: unknown): void {
  const t = stamp();
  const head = `[asw ${t}] ERROR ${context}`;
  bufferLine(head);
  console.error(head);
  if (err instanceof Error) {
    const m = `  message: ${err.message}`;
    bufferLine(m);
    console.error(m);
    if (err.stack) {
      bufferLine(err.stack);
      console.error(err.stack);
    }
  } else if (typeof err === "object" && err !== null) {
    const v = `  detail: ${JSON.stringify(err)}`;
    bufferLine(v);
    console.error(v);
  } else {
    const v = `  value: ${String(err)}`;
    bufferLine(v);
    console.error(v);
  }
}
