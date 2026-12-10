import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';

/**
 * Where an incoming request spends its time, as far as Operaton is concerned.
 *
 * Added after the Infra-board's RIP phase lists took 5-8 s on ACC while the same
 * queries took 26-52 ms when sent to ACC's Operaton directly (10 Dec 2026). Only
 * the backend can see the difference: how long each Operaton call takes from
 * Azure, and how much of a request is spent before, between or after them.
 *
 * AsyncLocalStorage carries the bookkeeping along the request's own async
 * chain, so no route or service passes anything along.
 */
interface RequestTiming {
  operatonCalls: number;
  operatonMsTotal: number;
  operatonMsMax: number;
  firstOperatonStart: number | null;
}

const store = new AsyncLocalStorage<RequestTiming>();

/** One Operaton call of the current request, by its start and end time. Outside a request: nothing. */
export function recordOperatonCall(startedAt: number, endedAt: number): void {
  const timing = store.getStore();
  if (!timing) return;
  const ms = endedAt - startedAt;
  timing.operatonCalls += 1;
  timing.operatonMsTotal += ms;
  timing.operatonMsMax = Math.max(timing.operatonMsMax, ms);
  if (timing.firstOperatonStart === null || startedAt < timing.firstOperatonStart) {
    timing.firstOperatonStart = startedAt;
  }
}

export interface RequestTimingOptions {
  /** A request that takes at least this long is logged. */
  thresholdMs: number;
  log: (message: string, meta: Record<string, unknown>) => void;
  now?: () => number;
}

/**
 * Logs a request that took at least `thresholdMs`, with its Operaton calls:
 * how many, their summed and longest duration (parallel calls overlap, so the
 * sum can exceed the request), and how long the request ran before the first.
 * Faster requests log nothing.
 */
export function requestTimingMiddleware({
  thresholdMs,
  log,
  now = Date.now,
}: RequestTimingOptions) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const timing: RequestTiming = {
      operatonCalls: 0,
      operatonMsTotal: 0,
      operatonMsMax: 0,
      firstOperatonStart: null,
    };
    const start = now();
    res.on('finish', () => {
      const ms = now() - start;
      if (ms < thresholdMs) return;
      log('Slow request', {
        method: req.method,
        path: req.path,
        status: res.statusCode,
        ms,
        operatonCalls: timing.operatonCalls,
        operatonMsTotal: timing.operatonMsTotal,
        operatonMsMax: timing.operatonMsMax,
        msBeforeFirstOperaton:
          timing.firstOperatonStart === null ? null : timing.firstOperatonStart - start,
      });
    });
    store.run(timing, next);
  };
}
