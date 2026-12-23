/**
 * Checks that a file's first bytes match the content type the client declared.
 * Only the start of the file is inspected, so this catches wrong or disguised files,
 * not damaged ones.
 */

const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PDF = Buffer.from('%PDF-');
const GIF87 = Buffer.from('GIF87a');
const GIF89 = Buffer.from('GIF89a');

const startsWith = (head: Buffer, ...signatures: Buffer[]) =>
  signatures.some((signature) => head.subarray(0, signature.length).equals(signature));

const isWebp = (head: Buffer) =>
  head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP';

function isText(head: Buffer): boolean {
  if (startsWith(head, ZIP, OLE, JPEG, PNG, PDF, GIF87, GIF89) || isWebp(head)) {
    return false;
  }
  // UTF-16 text legitimately contains zero bytes and starts with a byte order mark
  const utf16 = startsWith(head, Buffer.from([0xff, 0xfe]), Buffer.from([0xfe, 0xff]));
  return utf16 || !head.includes(0);
}

const CHECKS: Record<string, (head: Buffer) => boolean> = {
  // PDF readers accept a few stray bytes before the header
  'application/pdf': (head) => head.subarray(0, 1024).includes(PDF),
  'image/jpeg': (head) => startsWith(head, JPEG),
  'image/png': (head) => startsWith(head, PNG),
  'image/gif': (head) => startsWith(head, GIF87, GIF89),
  'image/webp': isWebp,
  // Password-protected xlsx files are stored in an OLE container
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': (head) => startsWith(head, ZIP, OLE),
  'application/vnd.ms-excel': (head) => startsWith(head, OLE),
  'text/csv': isText,
  'text/plain': isText,
  'application/json': isText,
};

/** Content types without a known check are accepted; the API decides which types are allowed */
export function matchesContentType(head: Buffer, mimeType: string): boolean {
  return CHECKS[mimeType]?.(head) ?? true;
}
