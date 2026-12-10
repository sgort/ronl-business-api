import express from 'express';
import request from 'supertest';

import { recordOperatonCall, requestTimingMiddleware } from './request-timing';

/** A clock the test moves by hand: each call returns the next value. */
function clock(...ticks: number[]) {
  let i = 0;
  return () => ticks[Math.min(i++, ticks.length - 1)];
}

function app(thresholdMs: number, now: () => number, log: jest.Mock) {
  const instance = express();
  instance.use(requestTimingMiddleware({ thresholdMs, now, log }));
  instance.get('/two-calls', async (_req, res) => {
    // Async, as a real route is: the bookkeeping must follow it across awaits.
    await Promise.resolve();
    recordOperatonCall(130, 180);
    await Promise.resolve();
    recordOperatonCall(140, 340);
    res.status(200).json({ ok: true });
  });
  instance.get('/no-calls', (_req, res) => res.status(401).json({ ok: false }));
  return instance;
}

describe('requestTimingMiddleware', () => {
  it('logs a slow request with its Operaton calls, their total and longest, and the time before the first', async () => {
    const log = jest.fn();
    // request start 100, finish 700
    await request(app(500, clock(100, 700), log)).get('/two-calls?x=1');

    expect(log).toHaveBeenCalledWith('Slow request', {
      method: 'GET',
      path: '/two-calls',
      status: 200,
      ms: 600,
      operatonCalls: 2,
      operatonMsTotal: 250,
      operatonMsMax: 200,
      msBeforeFirstOperaton: 30,
    });
  });

  it('logs nothing for a request under the threshold', async () => {
    const log = jest.fn();
    await request(app(500, clock(100, 300), log)).get('/two-calls');
    expect(log).not.toHaveBeenCalled();
  });

  it('reports a slow request without Operaton calls as such', async () => {
    const log = jest.fn();
    await request(app(500, clock(0, 900), log)).get('/no-calls');
    expect(log).toHaveBeenCalledWith(
      'Slow request',
      expect.objectContaining({
        status: 401,
        ms: 900,
        operatonCalls: 0,
        operatonMsTotal: 0,
        operatonMsMax: 0,
        msBeforeFirstOperaton: null,
      })
    );
  });
});

describe('requestTimingMiddleware with the real clock', () => {
  it('times with Date.now when no clock is given', async () => {
    const log = jest.fn();
    const instance = express();
    instance.use(requestTimingMiddleware({ thresholdMs: 0, log }));
    instance.get('/', (_req, res) => res.json({ ok: true }));
    await request(instance).get('/');
    expect(log).toHaveBeenCalledWith(
      'Slow request',
      expect.objectContaining({ ms: expect.any(Number) })
    );
  });
});

describe('recordOperatonCall', () => {
  it('does nothing outside a request', () => {
    expect(() => recordOperatonCall(0, 10)).not.toThrow();
  });
});
