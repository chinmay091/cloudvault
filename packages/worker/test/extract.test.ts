import { describe, it, expect } from 'vitest';
import { extractInChild } from '../src/extract/index.js';
import { MAX_TEXT_BYTES } from '../src/extract/extract.js';
import { pdf, png, xlsx } from './fixtures.js';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

describe('extraction', () => {
  it('PDF: page count, title, author and text', async () => {
    const file = pdf(['Turbine inspection', 'Second page'], { title: 'Quarterly Report', author: 'Asha Rao' });
    const { metadata, text } = await extractInChild(file, 'application/pdf');
    expect(metadata).toEqual({ pageCount: 2, title: 'Quarterly Report', author: 'Asha Rao' });
    expect(text).toBe('Quarterly Report\nAsha Rao\nTurbine inspection\nSecond page');
  });

  it('PDF without a title or author', async () => {
    const { metadata } = await extractInChild(pdf(['x']), 'application/pdf');
    expect(metadata).toEqual({ pageCount: 1, title: null, author: null });
  });

  it('image: width, height and format', async () => {
    expect(await extractInChild(png(640, 480), 'image/png')).toEqual({
      metadata: { width: 640, height: 480, format: 'png' },
      text: '',
    });
  });

  it('CSV: rows and columns, with quoted line breaks and other delimiters', async () => {
    const quoted = 'name,notes\nZoë,"two\nlines, one cell"\nLi,ok\n';
    expect((await extractInChild(Buffer.from(quoted), 'text/csv')).metadata).toEqual({ rowCount: 3, columnCount: 2 });
    expect((await extractInChild(Buffer.from('a;b;c\r\n1,5;2;3\r\n'), 'text/csv')).metadata).toEqual({ rowCount: 2, columnCount: 3 });
  });

  it('Excel: sheet names, row counts and cell text', async () => {
    const { metadata, text } = await extractInChild(xlsx({ Sales: [['Item', 'Qty'], ['Turbine', 12034]], Notes: [['done']] }), XLSX);
    expect(metadata).toEqual({ sheets: [{ name: 'Sales', rowCount: 2 }, { name: 'Notes', rowCount: 1 }] });
    expect(text).toBe('Sales\nItem\tQty\nTurbine\t12034\nNotes\ndone');
  });

  it('plain text: no metadata, text without characters Postgres rejects', async () => {
    expect(await extractInChild(Buffer.from('a\0b 東京'), 'text/plain')).toEqual({ metadata: null, text: 'ab 東京' });
    const utf16 = Buffer.from('\ufeffZoë', 'utf16le');
    expect((await extractInChild(utf16, 'text/plain')).text).toBe('Zoë');
  });

  it('long text is cut without breaking a character', async () => {
    const { metadata, text } = await extractInChild(Buffer.from('a' + '京'.repeat(200_000)), 'text/plain');
    expect(metadata).toEqual({ textTruncated: true });
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_TEXT_BYTES);
    expect(text).toMatch(/^a京+$/);
  });
});

describe('files that cannot be read', () => {
  it.each([
    ['damaged PDF', '%PDF-1.7 nothing else', 'application/pdf', 'unreadable'],
    ['password-protected PDF', pdf(['secret'], { encrypted: true }), 'application/pdf', 'password_protected'],
    ['ZIP that is not a workbook', Buffer.from('504b0304', 'hex'), XLSX, 'unreadable'],
    ['password-protected workbook', Buffer.from('d0cf11e0a1b11ae1', 'hex'), XLSX, 'password_protected'],
    ['truncated image', Buffer.from('ffd8ffe0', 'hex'), 'image/jpeg', 'unreadable'],
    ['old Excel format', Buffer.from('d0cf11e0a1b11ae1', 'hex'), 'application/vnd.ms-excel', 'unsupported'],
  ])('%s', async (_name, content, mimeType, error) => {
    expect(await extractInChild(Buffer.from(content as string), mimeType)).toEqual({ metadata: { error }, text: '' });
  });

  it('a small workbook that expands to 60 MB is refused', async () => {
    const bomb = xlsx({ S: [['x']] }, { 'xl/bomb.xml': new Uint8Array(60 * 1024 * 1024) });
    expect(bomb.length).toBeLessThan(200_000);
    expect((await extractInChild(bomb, XLSX)).metadata).toEqual({ error: 'too_large' });
  });

  it('running out of memory or time only ends the extraction process', async () => {
    // One cell in the very last row and column makes the parser build an enormous table
    const sheet = '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>1</v></c></row><row r="1048576"><c r="XFD1048576"><v>1</v></c></row></sheetData></worksheet>';
    const huge = xlsx({ S: [['x']] }, { 'xl/worksheets/sheet1.xml': Buffer.from(sheet) });
    const { metadata } = await extractInChild(huge, XLSX, 20_000);
    expect(['unreadable', 'timeout']).toContain(metadata!.error);

    expect((await extractInChild(pdf(['x']), 'application/pdf', 1)).metadata).toEqual({ error: 'timeout' });
  });
});
