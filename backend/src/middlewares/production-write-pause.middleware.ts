import type { RequestHandler } from 'express';

type WritePauseState = 'open' | 'paused' | 'invalid';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const getProductionWritePauseState = (
  configuredValue = process.env.PRODUCTION_WRITES_PAUSED
): WritePauseState => {
  const value = configuredValue?.trim().toLowerCase();
  if (configuredValue === undefined || value === 'false') return 'open';
  if (value === 'true') return 'paused';
  return 'invalid';
};

export const productionWritePauseMiddleware: RequestHandler = (req, res, next) => {
  if (SAFE_METHODS.has(req.method.toUpperCase())) {
    next();
    return;
  }

  const state = getProductionWritePauseState();
  if (state === 'open') {
    next();
    return;
  }

  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Retry-After', '300');
  res.status(503).json({
    success: false,
    message: 'Writes are temporarily paused for a production data operation.',
    error: {
      code: state === 'invalid' ? 'WRITE_PAUSE_CONFIG_INVALID' : 'PRODUCTION_WRITES_PAUSED',
    },
  });
};
