import fs from 'fs';
import path from 'path';
import { randomUUID } from 'node:crypto';
import { S3Client, PutObjectCommand, DeleteObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { config } from '../config';

const s3Bucket = process.env.AWS_S3_BUCKET_NAME || '';
const s3Region = process.env.AWS_REGION || 'ap-south-1';
const hasS3Config = !!(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY && s3Bucket);

const s3Client = hasS3Config
  ? new S3Client({
      region: s3Region,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
      },
    })
  : null;

export interface UploadFileResult {
  fileUrl: string;
  key: string;
  storageType: 'S3' | 'LOCAL';
}

export const uploadResumeFile = async (
  file: Express.Multer.File,
  candidateName: string
): Promise<UploadFileResult> => {
  const sanitizedName = candidateName.toLowerCase().replace(/[^a-z0-9]/g, '-');
  const ext = path.extname(file.originalname).toLowerCase();
  const fileName = `resume-${randomUUID()}${ext}`;
  const fileKey = `resumes/${sanitizedName}-${Date.now()}-${randomUUID()}${ext}`;

  // If AWS S3 credentials are provided, upload to AWS S3 bucket
  if (s3Client && s3Bucket) {
    const fileBuffer = file.buffer;
    await s3Client.send(
      new PutObjectCommand({
        Bucket: s3Bucket,
        Key: fileKey,
        Body: fileBuffer,
        ContentType: file.mimetype,
      })
    );

    const s3Url = `https://${s3Bucket}.s3.${s3Region}.amazonaws.com/${fileKey}`;
    return {
      fileUrl: s3Url,
      key: fileKey,
      storageType: 'S3',
    };
  }

  // Fallback to local storage URL
  await fs.promises.mkdir(config.upload.dir, { recursive: true });
  await fs.promises.writeFile(path.join(config.upload.dir, fileName), file.buffer, { flag: 'wx', mode: 0o600 });
  return {
    fileUrl: '/uploads/' + fileName,
    key: fileName,
    storageType: 'LOCAL',
  };
};

export async function readLegacyS3Resume(url: URL) {
  if (!s3Client || url.protocol !== 'https:' || url.host !== `${s3Bucket}.s3.${s3Region}.amazonaws.com`) return null;
  const key = decodeURIComponent(url.pathname.slice(1));
  if (!/^resumes\/[\w.-]+$/.test(key)) return null;
  const reply = await s3Client.send(new GetObjectCommand({ Bucket: s3Bucket, Key: key }));
  return reply.Body ? { stream: reply.Body, size: reply.ContentLength } : null;
}

export const deleteResumeFile = async (fileKey: string): Promise<boolean> => {
  try {
    if (s3Client && s3Bucket && fileKey.startsWith('resumes/')) {
      await s3Client.send(
        new DeleteObjectCommand({
          Bucket: s3Bucket,
          Key: fileKey,
        })
      );
      return true;
    }

    const localPath = path.join(config.upload.dir, path.basename(fileKey));
    if (fs.existsSync(localPath)) {
      fs.unlinkSync(localPath);
    }
    return true;
  } catch (err: any) {
    console.error('[STORAGE DELETE ERROR]:', err.message);
    return false;
  }
};
