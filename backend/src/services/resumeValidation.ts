import { createHash } from 'node:crypto';
import { connect } from 'node:net';
import path from 'node:path';
import { fromBuffer } from 'yauzl';
import { ResumeError, resumeUnavailable } from './resumeErrors';

export const RESUME_MIME = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
} as const;

function invalidResume() {
  return new ResumeError(422, 'INVALID_RESUME', 'Upload a valid, unencrypted PDF, DOC or DOCX document.');
}

async function validateDocx(bytes: Buffer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    fromBuffer(bytes, { lazyEntries: true, validateEntrySizes: true }, (error, zip) => {
      if (error || !zip || zip.entryCount > 2_000) {
        zip?.close();
        reject(invalidResume());
        return;
      }
      const required = new Set(['[Content_Types].xml', 'word/document.xml']);
      const seen = new Set<string>();
      let uncompressed = 0;
      zip.once('error', () => reject(invalidResume()));
      zip.once('end', () => required.size ? reject(invalidResume()) : resolve());
      zip.on('entry', (entry) => {
        const name = entry.fileName;
        uncompressed += entry.uncompressedSize;
        if (uncompressed > 40 * 1024 * 1024 || seen.has(name) || (entry.generalPurposeBitFlag & 1)
          || /(^\/|(^|\/)\.\.\/|\\|vbaProject\.bin$|^word\/activeX\/)/i.test(name)) {
          zip.close();
          reject(invalidResume());
          return;
        }
        seen.add(name);
        required.delete(name);
        if (name.endsWith('/')) {
          if (entry.uncompressedSize !== 0) {
            zip.close();
            reject(invalidResume());
          } else zip.readEntry();
          return;
        }
        zip.openReadStream(entry, (entryError, stream) => {
          if (entryError || !stream) {
            zip.close();
            reject(invalidResume());
            return;
          }
          stream.once('error', () => {
            zip.close();
            reject(invalidResume());
          });
          stream.once('end', () => zip.readEntry());
          stream.resume();
        });
      });
      zip.readEntry();
    });
  });
}

export async function inspectResume(bytes: Buffer, suppliedName: string, maxBytes: number) {
  if (bytes.length > maxBytes) throw new ResumeError(413, 'RESUME_TOO_LARGE', 'The resume exceeds the file size limit.');
  const name = suppliedName.replace(/.*[\\/]/, '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(-180);
  const extension = path.extname(name).toLowerCase() as keyof typeof RESUME_MIME;
  if (!Object.hasOwn(RESUME_MIME, extension)) throw invalidResume();
  switch (extension) {
    case '.pdf':
      if (!/^%PDF-[12]\.\d/.test(bytes.subarray(0, 8).toString('ascii'))
        || !bytes.subarray(-2048).includes(Buffer.from('%%EOF'))) throw invalidResume();
      break;
    case '.doc':
      if (!bytes.subarray(0, 8).equals(Buffer.from('d0cf11e0a1b11ae1', 'hex'))
        || bytes.length < 512 || !bytes.includes(Buffer.from('WordDocument\0', 'utf16le'))) throw invalidResume();
      break;
    case '.docx':
      await validateDocx(bytes);
      break;
  }
  return { name, extension, mimeType: RESUME_MIME[extension], size: bytes.byteLength,
    hash: createHash('sha256').update(bytes).digest('hex') };
}

export function scanResume(bytes: Buffer): Promise<void> {
  const socketPath = process.env.RESUME_CLAMD_SOCKET?.trim();
  const host = process.env.RESUME_CLAMD_HOST?.trim();
  const port = Number(process.env.RESUME_CLAMD_PORT || 3310);
  if ((!socketPath && !host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.reject(resumeUnavailable());
  }
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath ? { path: socketPath } : { host, port });
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    let reply = '';
    let completed = false;
    const finish = (error?: ResumeError) => {
      if (completed) return;
      completed = true;
      socket.destroy();
      if (error) reject(error); else resolve();
    };
    socket.setTimeout(9_000);
    socket.once('connect', () => {
      socket.write(Buffer.from('zINSTREAM\0'));
      socket.write(length);
      socket.write(bytes);
      socket.write(Buffer.alloc(4));
    });
    socket.on('data', (data) => {
      reply += data.toString('ascii');
      if (reply.length > 1024) finish(resumeUnavailable());
      const end = reply.indexOf('\0');
      if (end === -1) return;
      const status = reply.slice(0, end);
      if (status === 'stream: OK') finish();
      else if (status.endsWith(' FOUND')) finish(new ResumeError(422, 'UNSAFE_RESUME', 'This resume did not pass the safety scan.'));
      else finish(resumeUnavailable());
    });
    socket.once('timeout', () => finish(resumeUnavailable()));
    socket.once('error', () => finish(resumeUnavailable()));
    socket.once('close', () => finish(resumeUnavailable()));
  });
}
