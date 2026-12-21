import crypto from 'crypto';
import { Readable } from 'stream';
import { S3Client, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';

/**
 * S3 / R2 access for the worker (same env vars as the API)
 */

let s3Client: S3Client | null = null;

function getS3Client(): S3Client {
  if (!s3Client) {
    const endpoint = process.env.S3_ENDPOINT;
    s3Client = new S3Client({
      region: process.env.AWS_REGION || 'ap-south-1',
      ...(endpoint && { endpoint, forcePathStyle: true }),
    });
  }
  return s3Client;
}

/**
 * Stream an object and compute its SHA-256 and byte count
 */
export async function hashObject(bucket: string, key: string): Promise<{ checksum: string; bytes: number }> {
  const res = await getS3Client().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const hash = crypto.createHash('sha256');
  let bytes = 0;

  for await (const chunk of res.Body as Readable) {
    hash.update(chunk);
    bytes += chunk.length;
  }

  return { checksum: hash.digest('hex'), bytes };
}

/**
 * Delete an object (succeeds if it does not exist)
 */
export async function deleteObject(bucket: string, key: string): Promise<void> {
  await getS3Client().send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}
