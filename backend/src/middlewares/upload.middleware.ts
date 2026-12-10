import multer from 'multer';
import rateLimit from 'express-rate-limit';
import path from 'path';
import fs from 'fs';
import { config } from '../config';
import { ResumeError } from '../services/resumeErrors';
import { RESUME_MIME } from '../services/resumeValidation';

export const resumeSubmissionLimit = rateLimit({
  windowMs: 5 * 60_000,
  limit: 25,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
});

// Ensure upload directory exists
if (!fs.existsSync(config.upload.dir)) {
  fs.mkdirSync(config.upload.dir, { recursive: true });
}

const fileFilter = (
  req: any,
  file: Express.Multer.File,
  cb: multer.FileFilterCallback
) => {
  const ext = path.extname(file.originalname).toLowerCase() as keyof typeof RESUME_MIME;
  const mime = RESUME_MIME[ext];

  if (mime && (file.mimetype === mime || file.mimetype === 'application/octet-stream')) {
    file.mimetype = mime;
    cb(null, true);
  } else {
    cb(new ResumeError(422, 'INVALID_RESUME', 'Only PDF, DOC and DOCX resumes are accepted.'));
  }
};

export const uploadResume = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: config.upload.maxFileSizeMb * 1024 * 1024,
    files: 1,
    fields: 70,
    fieldSize: 32 * 1024,
  },
  fileFilter,
});

/**
 * Memory storage for Excel and CSV bulk uploads.
 * Keeps file buffer in memory for safe parsing and avoids temporary disk artifacts.
 */
const spreadsheetFilter = (
  req: any,
  file: Express.Multer.File,
  cb: multer.FileFilterCallback
) => {
  const allowedExtensions = ['.xlsx', '.xls', '.csv'];
  const ext = path.extname(file.originalname).toLowerCase();

  if (allowedExtensions.includes(ext)) {
    cb(null, true);
  } else {
    cb(new Error('Invalid file format. Only Excel (.xlsx, .xls) and CSV (.csv) files are supported for bulk candidate import.'));
  }
};

export const uploadSpreadsheet = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB maximum file size
  },
  fileFilter: spreadsheetFilter,
});
