import { readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';
import { docCharsToParagraphs, docToHtml, DocParseError, isCfbFile } from '@/utils/doc';

const fixture = (name: string) =>
  new Uint8Array(readFileSync(resolve(__dirname, `../fixtures/data/${name}`)));

describe('Word 97–2003 (.doc) text extraction', () => {
  it('recognises the OLE compound file signature', () => {
    expect(isCfbFile(fixture('word97-sample.doc'))).toBe(true);
    expect(isCfbFile(new TextEncoder().encode('%PDF-1.7'))).toBe(false);
  });

  it('extracts Chinese text, line breaks and table cells as paragraphs', () => {
    const html = docToHtml(fixture('word97-sample.doc'));
    expect(html).toContain('<p>微信文档测试</p>');
    expect(html).toContain('<p>第一段：中文与 English mixed。</p>');
    expect(html).toContain('第二段<br/>段内换行');
    expect(html).toContain('<p>单元格A</p>');
    expect(html).toContain('<p>单元格B</p>');
    expect(html).toContain('Last paragraph &amp; symbols &lt;ok&gt;');
  });

  it('decodes single-byte (compressed) pieces', () => {
    const html = docToHtml(fixture('word97-ascii.doc'));
    expect(html).toBe('<p>Plain ASCII only document.</p>\n<p>Second line here.</p>');
  });

  it('keeps field results and drops field instructions', () => {
    const chars = '\u0013 HYPERLINK "https://x" \u0014Readest\u0015 rocks\r';
    expect(docCharsToParagraphs(chars)).toEqual([['Readest rocks']]);
  });

  it('drops object placeholders and keeps soft line breaks', () => {
    expect(docCharsToParagraphs('a\u0001b\u000bc\r\r\fd\u0007')).toEqual([['ab', 'c'], ['d']]);
  });

  it('rejects files that are not Word documents', () => {
    expect(() => docToHtml(new TextEncoder().encode('not a doc'))).toThrow(DocParseError);
  });
});
