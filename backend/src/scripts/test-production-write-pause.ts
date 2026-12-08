import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import {
  getProductionWritePauseState,
  productionWritePauseMiddleware,
} from '../middlewares/production-write-pause.middleware';

const runMiddleware = (method: string): {
  nextCalls: number;
  statusCode: number | null;
  headers: Record<string, string>;
  body: unknown;
} => {
  let nextCalls = 0;
  let statusCode: number | null = null;
  let body: unknown;
  const headers: Record<string, string> = {};
  const response = {
    setHeader(name: string, value: string) {
      headers[name] = value;
      return this;
    },
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(value: unknown) {
      body = value;
      return this;
    },
  } as unknown as Response;

  productionWritePauseMiddleware(
    { method } as Request,
    response,
    () => {
      nextCalls++;
    }
  );
  return { nextCalls, statusCode, headers, body };
};

const originalPauseValue = process.env.PRODUCTION_WRITES_PAUSED;
try {
  assert.equal(getProductionWritePauseState(undefined), 'open');
  assert.equal(getProductionWritePauseState('false'), 'open');
  assert.equal(getProductionWritePauseState('true'), 'paused');
  assert.equal(getProductionWritePauseState(''), 'invalid');
  assert.equal(getProductionWritePauseState('enabled'), 'invalid');

  delete process.env.PRODUCTION_WRITES_PAUSED;
  assert.equal(runMiddleware('POST').nextCalls, 1);
  assert.equal(runMiddleware('GET').nextCalls, 1);
  assert.equal(runMiddleware('OPTIONS').nextCalls, 1);

  process.env.PRODUCTION_WRITES_PAUSED = 'true';
  const paused = runMiddleware('PATCH');
  assert.equal(paused.nextCalls, 0);
  assert.equal(paused.statusCode, 503);
  assert.equal(paused.headers['Retry-After'], '300');
  assert.deepEqual(paused.body, {
    success: false,
    message: 'Writes are temporarily paused for a production data operation.',
    error: { code: 'PRODUCTION_WRITES_PAUSED' },
  });
  assert.equal(runMiddleware('GET').nextCalls, 1);
  assert.equal(runMiddleware('TRACE').statusCode, 503);

  process.env.PRODUCTION_WRITES_PAUSED = 'yes';
  const invalid = runMiddleware('DELETE');
  assert.equal(invalid.statusCode, 503);
  assert.deepEqual(invalid.body, {
    success: false,
    message: 'Writes are temporarily paused for a production data operation.',
    error: { code: 'WRITE_PAUSE_CONFIG_INVALID' },
  });
} finally {
  if (originalPauseValue === undefined) delete process.env.PRODUCTION_WRITES_PAUSED;
  else process.env.PRODUCTION_WRITES_PAUSED = originalPauseValue;
}

console.log('Production write-pause middleware tests passed.');
