import { parse } from 'csv-parse/sync';
import { unzipSync, zipSync } from 'fflate';
import { imageSize } from 'image-size';
import readWorkbook from 'read-excel-file/universal-single-thread';
import { getDocumentProxy } from 'unpdf';

/**
 * Reads metadata and searchable text out of a file's contents.
 * Runs in a separate process (see child.ts), because parsers can crash or hang on hostile files.
 */

export interface Extracted {
  metadata: Record<string, unknown> | null;
  text: string;
}

/** Reported to the user as `extractedMetadata.error` */
export class ExtractionError extends Error {
  constructor(public code: 'password_protected' | 'unreadable' | 'too_large' | 'unsupported') {
    super(code);
  }
}

// Postgres cannot index much more than this per file
export const MAX_TEXT_BYTES = 400 * 1024;
const MAX_UNZIPPED_BYTES = 40 * 1024 * 1024;
// Leaves time to return what was read before the process is stopped
const PDF_TIME_BUDGET_MS = 15_000;

const CSV_DELIMITERS = [',', ';', '\t', '|'];

function decodeText(data: Uint8Array): string {
  const utf16 = (data[0] === 0xff && data[1] === 0xfe) ? 'utf-16le' : (data[0] === 0xfe && data[1] === 0xff) ? 'utf-16be' : null;
  return new TextDecoder(utf16 ?? 'utf-8').decode(data);
}

async function extractPdf(data: Uint8Array): Promise<Extracted> {
  const deadline = Date.now() + PDF_TIME_BUDGET_MS;
  const pdf = await getDocumentProxy(data, { verbosity: 0 }).catch((error: Error) => {
    throw new ExtractionError(error.name === 'PasswordException' ? 'password_protected' : 'unreadable');
  });
  const { info } = (await pdf.getMetadata()) as { info: { Title?: unknown; Author?: unknown } };
  const field = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 500) : null);

  let text = '';
  let page = 1;
  for (; page <= pdf.numPages && text.length < MAX_TEXT_BYTES && Date.now() < deadline; page++) {
    const content = await (await pdf.getPage(page)).getTextContent();
    text += content.items.map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : '')).join('') + '\n';
  }

  const metadata = { pageCount: pdf.numPages, title: field(info.Title), author: field(info.Author) };
  return { metadata: page <= pdf.numPages ? { ...metadata, textTruncated: true } : metadata, text };
}

function extractImage(data: Uint8Array): Extracted {
  const { width, height, type } = imageSize(data);
  return { metadata: { width, height, format: type === 'jpg' ? 'jpeg' : type }, text: '' };
}

function extractCsv(data: Uint8Array): Extracted {
  const text = decodeText(data);
  const firstLine = text.slice(0, 10_000).split('\n', 1)[0];
  const count = (delimiter: string) => firstLine.split(delimiter).length;
  const delimiter = CSV_DELIMITERS.reduce((best, next) => (count(next) > count(best) ? next : best));

  let rowCount = 0;
  let columnCount = 0;
  try {
    parse(text, {
      delimiter,
      relax_column_count: true,
      relax_quotes: true,
      skip_empty_lines: true,
      // Returning null keeps the rows out of memory
      on_record: (record: string[]) => {
        rowCount++;
        columnCount = Math.max(columnCount, record.length);
        return null;
      },
    });
  } catch {
    // Still searchable, even if the rows cannot be counted
    return { metadata: { error: 'unreadable' }, text };
  }
  return { metadata: { rowCount, columnCount }, text };
}

async function extractXlsx(data: Uint8Array): Promise<Extracted> {
  if (data[0] === 0xd0) throw new ExtractionError('password_protected');

  // Unzip only the parts that are needed, within a limit: a small file can expand to gigabytes
  let unzipped = 0;
  const parts = unzipSync(data, {
    filter: (entry) => {
      if (!/\.(xml|rels)$/.test(entry.name)) return false;
      unzipped += entry.originalSize;
      if (unzipped > MAX_UNZIPPED_BYTES) throw new ExtractionError('too_large');
      return true;
    },
  });
  const sheets = await readWorkbook(zipSync(parts, { level: 0 }).slice().buffer);

  let text = '';
  for (const { sheet, data: rows } of sheets) {
    text += `${sheet}\n`;
    for (const row of rows) {
      if (text.length >= MAX_TEXT_BYTES) break;
      const cells = row.filter((cell) => cell !== null);
      text += cells.map((cell) => (cell instanceof Date ? cell.toISOString().slice(0, 10) : String(cell))).join('\t') + '\n';
    }
  }
  return { metadata: { sheets: sheets.map(({ sheet, data: rows }) => ({ name: sheet, rowCount: rows.length })) }, text };
}

async function extractRaw(data: Uint8Array, mimeType: string): Promise<Extracted> {
  switch (mimeType) {
    case 'application/pdf':
      return extractPdf(data);
    case 'image/jpeg':
    case 'image/png':
    case 'image/gif':
    case 'image/webp':
      return extractImage(data);
    case 'text/csv':
      return extractCsv(data);
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
      return extractXlsx(data);
    case 'text/plain':
    case 'application/json':
      return { metadata: null, text: decodeText(data) };
    default:
      throw new ExtractionError('unsupported');
  }
}

/** Postgres rejects zero characters and unpaired surrogates */
const clean = (value: string) => Buffer.from(value.replaceAll('\0', '')).toString();

export async function extract(data: Uint8Array, mimeType: string): Promise<Extracted> {
  let result: Extracted;
  try {
    result = await extractRaw(data, mimeType);
  } catch (error) {
    throw error instanceof ExtractionError ? error : new ExtractionError('unreadable');
  }

  const metadata = result.metadata && JSON.parse(JSON.stringify(result.metadata), (_key, v) => (typeof v === 'string' ? clean(v) : v));
  // Titles, authors and sheet names should be searchable too
  const heading = [metadata?.title, metadata?.author].filter(Boolean).join('\n');
  const bytes = Buffer.from(clean(heading ? `${heading}\n${result.text}` : result.text).trim());
  if (bytes.length <= MAX_TEXT_BYTES) return { metadata, text: bytes.toString() };

  // The cut can split a character, which then decodes to a replacement character
  const text = bytes.subarray(0, MAX_TEXT_BYTES).toString().replace(/\ufffd$/, '');
  return { metadata: { ...metadata, textTruncated: true }, text };
}
