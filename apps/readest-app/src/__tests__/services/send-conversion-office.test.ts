import { readFileSync } from 'fs';
import { resolve } from 'path';
import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, test } from 'vitest';
import { DocumentLoader } from '@/libs/document';
import { convertToEpub, isConvertible, mimeToKind } from '@/services/send/conversion/convertToEpub';
import { ConversionError } from '@/services/send/conversion/types';

const fixture = (name: string): ArrayBuffer => {
  const bytes = readFileSync(resolve(__dirname, `../fixtures/data/${name}`));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
};

const unpack = async (file: File) => unzipSync(new Uint8Array(await file.arrayBuffer()));

describe('Excel / PowerPoint MIME types', () => {
  test('are recognised as convertible', () => {
    const sheet = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    const slides = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    expect(isConvertible(sheet)).toBe(true);
    expect(isConvertible('application/vnd.ms-excel')).toBe(true);
    expect(isConvertible(slides)).toBe(true);
    expect(isConvertible('application/vnd.ms-powerpoint')).toBe(true);
    expect(mimeToKind(sheet)).toBe('xlsx');
    expect(mimeToKind('application/vnd.ms-excel')).toBe('xls');
    expect(mimeToKind(slides)).toBe('pptx');
    expect(mimeToKind('application/vnd.ms-powerpoint')).toBe('ppt');
  });
});

describe('convertToEpub — spreadsheets', () => {
  test.each(['xlsx', 'xls'] as const)('%s becomes one chapter per sheet', async (kind) => {
    const book = await convertToEpub({
      kind,
      bytes: fixture(`office-sample.${kind}`),
      fileName: `销售.${kind}`,
    });
    expect(book.title).toBe('销售');
    expect(book.file.name).toBe('销售.epub');

    const files = await unpack(book.file);
    const opf = strFromU8(files['content.opf']!);
    const toc = strFromU8(files['toc.ncx']!);
    expect(toc).toContain('销售表');
    expect(opf).toContain('<dc:language>zh</dc:language>');
    expect(strFromU8(files['style.css']!)).toContain('table.sheet');
    expect(strFromU8(files['OEBPS/chapter1.xhtml']!)).toContain('<table class="sheet">');
    expect(strFromU8(files['OEBPS/chapter1.xhtml']!)).toContain('苹果');
  });

  test('a long xls turns into a chapter per 300 rows', async () => {
    const book = await convertToEpub({
      kind: 'xls',
      bytes: fixture('office-sample.xls'),
      fileName: 'long.xls',
    });
    const files = await unpack(book.file);
    expect(Object.keys(files).filter((name) => /OEBPS\/chapter\d+\.xhtml/.test(name))).toHaveLength(
      4,
    );
    expect(strFromU8(files['toc.ncx']!)).toContain('长表 · 301–600');
  });

  test('the EPUB opens in the reader with the sheets as its table of contents', async () => {
    const book = await convertToEpub({
      kind: 'xlsx',
      bytes: fixture('office-sample.xlsx'),
      fileName: '销售.xlsx',
    });
    const { book: doc } = await new DocumentLoader(book.file).open();
    expect(doc.sections).toHaveLength(2);
    expect(doc.toc?.map((item) => item.label)).toEqual(['销售表', 'Summary']);
    expect(doc.metadata.title).toBe('销售');
  });

  test('is deterministic — converting twice gives byte-identical EPUBs', async () => {
    const run = () =>
      convertToEpub({ kind: 'xlsx', bytes: fixture('office-sample.xlsx'), fileName: 'a.xlsx' });
    const [a, b] = [await run(), await run()];
    expect(new Uint8Array(await a.file.arrayBuffer())).toEqual(
      new Uint8Array(await b.file.arrayBuffer()),
    );
  });
});

describe('convertToEpub — presentations', () => {
  test.each(['pptx', 'ppt'] as const)('%s becomes one chapter per slide', async (kind) => {
    const book = await convertToEpub({
      kind,
      bytes: fixture(`office-sample.${kind}`),
      fileName: `汇报.${kind}`,
    });
    const files = await unpack(book.file);
    const slides = Object.keys(files).filter((name) => /OEBPS\/chapter\d+\.xhtml/.test(name));
    expect(slides).toHaveLength(kind === 'pptx' ? 5 : 2);
    expect(strFromU8(files['style.css']!)).toContain('figure.slide-picture');
  });

  test('pptx pictures are packaged and listed in the manifest', async () => {
    const book = await convertToEpub({
      kind: 'pptx',
      bytes: fixture('office-sample.pptx'),
      fileName: 'deck.pptx',
    });
    const files = await unpack(book.file);
    const image = Object.keys(files).find((name) => name.startsWith('OEBPS/images/'));
    expect(image).toBeDefined();
    expect(strFromU8(files['content.opf']!)).toContain('media-type="image/png"');
    expect(strFromU8(files['OEBPS/chapter4.xhtml']!)).toContain('<img src="images/');
  });

  test('the EPUB opens in the reader with the slide titles as its table of contents', async () => {
    const book = await convertToEpub({
      kind: 'pptx',
      bytes: fixture('office-sample.pptx'),
      fileName: 'deck.pptx',
    });
    const { book: doc } = await new DocumentLoader(book.file).open();
    expect(doc.sections).toHaveLength(5);
    expect(doc.toc?.map((item) => item.label)).toEqual([
      '1. 季度汇报',
      '2. 要点',
      '3. 数据表',
      '4. 图片页',
      '幻灯片 5',
    ]);
  });
});

describe('convertToEpub — bad Office input', () => {
  test.each(['xlsx', 'xls', 'pptx', 'ppt'] as const)('%s: empty file', async (kind) => {
    await expect(convertToEpub({ kind, bytes: new ArrayBuffer(0) })).rejects.toMatchObject({
      code: 'empty_input',
    });
  });

  test.each(['xlsx', 'xls', 'pptx', 'ppt'] as const)('%s: garbage bytes', async (kind) => {
    const bytes = new TextEncoder().encode('this is not an office file').buffer as ArrayBuffer;
    const error = await convertToEpub({ kind, bytes }).catch((e) => e);
    expect(error).toBeInstanceOf(ConversionError);
    expect(error.code).toBe('parse_failed');
  });

  test('plain HTML conversion does not pick up the table styles', async () => {
    const html = '<html><head><title>Doc</title></head><body><p>Stable content.</p></body></html>';
    const book = await convertToEpub({
      kind: 'html',
      bytes: new TextEncoder().encode(html).buffer as ArrayBuffer,
    });
    expect(strFromU8((await unpack(book.file))['style.css']!)).not.toContain('table.sheet');
  });
});
