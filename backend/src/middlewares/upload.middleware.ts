import multer from 'multer';
import { randomUUID } from 'crypto';
import type { Request, Response, NextFunction } from 'express';
import { inflateRawSync } from 'zlib';
import path from 'path';
import fs from 'fs';
import { config } from '../config';

// Ensure upload directory exists
if (!fs.existsSync(config.upload.dir)) {
  fs.mkdirSync(config.upload.dir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, config.upload.dir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    const uniqueName = `resume-${Date.now()}-${randomUUID()}${ext}`;
    cb(null, uniqueName);
  },
});

const fileFilter = (
  req: any,
  file: Express.Multer.File,
  cb: multer.FileFilterCallback
) => {
  const allowedExtensions = ['.pdf', '.docx'];
  const ext = path.extname(file.originalname).toLowerCase();

  if (allowedExtensions.includes(ext) && (file.mimetype === 'application/octet-stream' || file.mimetype === (ext === '.pdf' ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'))) {
    cb(null, true);
  } else {
    cb(new Error('Invalid file type. Only PDF and DOCX files are permitted for resumes.'));
  }
};

const resumeParser = multer({
  storage,
  limits: {
    fileSize: Math.min(5, config.upload.maxFileSizeMb) * 1024 * 1024,
    files: 1,
  },
  fileFilter,
});


// Basic structural checks, not an antivirus or a full PDF parser. Compressed PDF objects are not inspected; object streams are standard PDF features.
function validateResume(data: Buffer, ext: string): void {
  if (ext === '.pdf') {
    if (!data.subarray(0, 8).toString('ascii').startsWith('%PDF-') ||
        !/%%EOF\s*$/.test(data.toString('latin1'))) throw new Error('Invalid PDF');
    const raw = data.toString('latin1').replace(/#([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
    if (/\/(?:JavaScript|JS|Launch|EmbeddedFile|EmbeddedFiles|RichMedia|OpenAction|AA|XFA|Encrypt)\b/i.test(raw))
      throw new Error('Unsupported PDF features');
    return;
  }
  if (ext !== '.docx' || data.readUInt32LE(0) !== 0x04034b50) throw new Error('Invalid DOCX');
  // Read bounded ZIP local entries; reject streaming descriptors, encryption and unsupported compression.
  let p = 0, count = 0, total = 0;
  const names = new Set<string>();
  while (p + 30 <= data.length && data.readUInt32LE(p) === 0x04034b50) {
    const flags = data.readUInt16LE(p + 6), method = data.readUInt16LE(p + 8);
    const compressed = data.readUInt32LE(p + 18), size = data.readUInt32LE(p + 22);
    const nl = data.readUInt16LE(p + 26), el = data.readUInt16LE(p + 28);
    const start = p + 30 + nl + el, end = start + compressed;
    if (++count > 512 || (flags & 9) || ![0, 8].includes(method) || end > data.length ||
        size > 10 * 1024 * 1024 || (total += size) > 20 * 1024 * 1024) throw new Error('Unsupported DOCX archive');
    const name = data.subarray(p + 30, p + 30 + nl).toString('utf8').toLowerCase();
    if (names.has(name) || /(?:^\/|\\|(?:^|\/)\.\.(?:\/|$)|vbaproject|vbadata|activex|embeddings\/|\.exe$|\.dll$|\.bin$)/i.test(name)) throw new Error('Unsupported DOCX content');
    names.add(name);
    const part = method === 0 ? data.subarray(start, end) : inflateRawSync(data.subarray(start, end), { maxOutputLength: Math.max(1, size) });
    if (part.length !== size) throw new Error('Invalid DOCX entry');
    if (/\.(xml|rels)$/.test(name) && /<!DOCTYPE|<!ENTITY|macroenabled|TargetMode\s*=\s*["']External["']|<\w*:altChunk\b/i.test(part.toString('utf8'))) throw new Error('Unsupported DOCX XML');
    p = end;
  }
  if (p + 4 > data.length || data.readUInt32LE(p) !== 0x02014b50 ||
      !names.has('[content_types].xml') || !names.has('word/document.xml')) throw new Error('Invalid DOCX structure');
}

export const uploadResume = {
  single(field: string) {
    return (req: Request, res: Response, next: NextFunction) => {
      resumeParser.single(field)(req, res, async (err: unknown) => {
        if (err) return res.status(400).json({ success: false, message: 'Upload rejected. Use PDF or DOCX, maximum 5 MB.' });
        if (!req.file) return next();
        try {
          validateResume(await fs.promises.readFile(req.file.path), path.extname(req.file.originalname).toLowerCase());
        } catch {
          await fs.promises.unlink(req.file.path).catch(() => undefined);
          return res.status(400).json({ success: false, message: 'Resume rejected: invalid or unsupported document content. Please export a clean PDF or DOCX.' });
        }
        return next();
      });
    };
  },
};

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
