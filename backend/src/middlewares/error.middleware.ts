import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import { Prisma } from '@prisma/client';
import { FirestoreHttpError } from '../repositories/firestoreCoreRepository';

export const errorHandler = (
  err: any,
  req: Request,
  res: Response,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  next: NextFunction
): void => {
  const handlesResume = Boolean(req.file) || typeof req.route?.path === 'string' && req.route.path.includes('/resume');
  if (handlesResume) {
    // Resume failures can carry provider request details, file names or candidate information.
    if (!(err?.statusCode < 500)) console.warn('[RESUME] Request failed');
  } else {
    console.error('[API ERROR]', {
      path: req.originalUrl,
      method: req.method,
      name: err?.name,
      code: err?.code,
      message: err?.message,
      stack: err?.stack,
    });
  }

  // 1. Zod Validation Errors
  if (err instanceof ZodError) {
    const details = err.errors.map((e) => ({
      path: e.path.join('.'),
      message: e.message,
    }));
    res.status(400).json({
      success: false,
      message: 'Validation failed: ' + details.map((d) => `${d.path}: ${d.message}`).join(', '),
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Request payload validation failed.',
        details,
      },
    });
    return;
  }

  // 1b. Firestore Repository HTTP & gRPC Errors
  if (err instanceof FirestoreHttpError) {
    res.status(err.statusCode).json({
      success: false,
      message: err.message,
      error: {
        code: err.code,
        message: err.message,
      },
    });
    return;
  }

  if (err?.code === 6 || err?.code === 'already-exists' || err?.code === 'ALREADY_EXISTS') {
    res.status(409).json({
      success: false,
      message: 'A record with this unique value already exists.',
      error: {
        code: 'UNIQUE_CONSTRAINT_VIOLATION',
        message: 'A record with this unique value already exists.',
      },
    });
    return;
  }

  if (err?.code === 10 || err?.code === 'aborted' || err?.code === 'ABORTED') {
    res.status(409).json({
      success: false,
      message: 'Concurrent modification detected. Please retry your request.',
      error: {
        code: 'TRANSACTION_CONFLICT',
        message: 'Concurrent modification detected. Please retry your request.',
      },
    });
    return;
  }

  // 2. Prisma Known Request Errors
  if (err instanceof Prisma.PrismaClientValidationError) {
    const cleanMsg = handlesResume ? 'Unable to save resume information.' :
      (err.message || 'Payload validation failed').split('\n').filter(Boolean).pop() || 'Invalid data payload';
    res.status(400).json({
      success: false,
      message: `Database validation failed: ${cleanMsg.trim()}`,
      error: {
        code: 'PRISMA_VALIDATION_ERROR',
        message: cleanMsg.trim(),
      },
    });
    return;
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      const target = Array.isArray(err.meta?.target) ? err.meta.target.join(', ') : 'field';
      res.status(409).json({
        success: false,
        message: `A record with this ${target} already exists.`,
        error: {
          code: 'UNIQUE_CONSTRAINT_VIOLATION',
          message: `A record with this ${target} already exists.`,
        },
      });
      return;
    }

    if (err.code === 'P2025') {
      res.status(404).json({
        success: false,
        message: 'The requested record could not be found.',
        error: {
          code: 'RECORD_NOT_FOUND',
          message: 'The requested record could not be found.',
        },
      });
      return;
    }

    if (err.code === 'P2003') {
      res.status(409).json({
        success: false,
        message: 'Operation cannot be completed because related records depend on this resource.',
        error: {
          code: 'FOREIGN_KEY_VIOLATION',
          message: 'Operation cannot be completed because related records depend on this resource.',
        },
      });
      return;
    }
  }

  // 3. Multer Upload Errors
  if (err.name === 'MulterError') {
    res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({
      success: false,
      message: `File upload error: ${err.message}`,
      error: {
        code: 'FILE_UPLOAD_ERROR',
        message: err.message,
      },
    });
    return;
  }

  // 4. Custom Application Errors with explicit status codes
  const statusCode = err.statusCode || (typeof err.status === 'number' ? err.status : 500);
  const errorCode = err.code || (statusCode === 404 ? 'NOT_FOUND' : statusCode === 403 ? 'FORBIDDEN' : statusCode === 401 ? 'UNAUTHORIZED' : 'INTERNAL_SERVER_ERROR');
  
  // Sanitize message: never expose internal database connection strings, passwords, or raw SQL in production
  let publicMessage = err.message || 'An unexpected server error occurred.';
  if (statusCode === 500 && process.env.NODE_ENV === 'production') {
    publicMessage = 'An unexpected internal server error occurred. Please try again later.';
  }

  res.status(statusCode).json({
    success: false,
    message: publicMessage,
    error: {
      code: errorCode,
      message: publicMessage,
    },
  });
};

