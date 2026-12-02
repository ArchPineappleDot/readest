import { readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';
import { pptToBook, pptxToBook } from '@/utils/presentation';

const fixture = (name: string) =>
  new Uint8Array(readFileSync(resolve(__dirname, `../fixtures/data/${name}`)));

describe('pptx presentations', () => {
  const book = pptxToBook(fixture('office-sample.pptx'));

  it('makes one chapter per slide, titled by the slide title', () => {
    expect(book.chapters.map((c) => c.title)).toEqual([
      '1. 季度汇报',
      '2. 要点',
      '3. 数据表',
      '4. 图片页',
      '幻灯片 5',
    ]);
  });

  it('keeps subtitles and speaker notes', () => {
    const first = book.chapters[0]!.html;
    expect(first).toContain('<p>产品部 · 2024</p>');
    expect(first).toContain('备注');
    expect(first).toContain('开场白：先讲结论。');
  });

  it('nests bullet levels and escapes special characters', () => {
    const html = book.chapters[1]!.html;
    expect(html).toMatch(/<li>第一点\s*<ul>\s*<li>第一点的细节<\/li><\/ul><\/li>/);
    expect(html).toContain('<li>第二点 &amp; &lt;特殊字符&gt;</li>');
  });

  it('turns tables into HTML tables with a header row', () => {
    const html = book.chapters[2]!.html;
    expect(html).toContain('<th>指标</th>');
    expect(html).toContain('<td>1,200</td>');
    expect(html).toContain('<td>800</td>');
  });

  it('embeds slide pictures and references them from the chapter', () => {
    expect(book.images).toHaveLength(1);
    expect(book.images[0]!.mime).toBe('image/png');
    expect(book.images[0]!.bytes.length).toBeGreaterThan(50);
    expect(book.chapters[3]!.html).toContain(`<img src="${book.images[0]!.path}"`);
  });

  it('reads text boxes that are not placeholders', () => {
    expect(book.chapters[4]!.html).toContain('<p>没有标题的文本框</p>');
  });

  it('rejects files that are not presentations', () => {
    expect(() => pptxToBook(new TextEncoder().encode('not a zip'))).toThrow();
    expect(() => pptxToBook(fixture('office-sample.xlsx'))).toThrow(/presentation/);
  });
});

describe('ppt presentations (PowerPoint 97–2003)', () => {
  const book = pptToBook(fixture('office-sample.ppt'));

  it('reads only the latest save of an incrementally saved file', () => {
    expect(book.chapters.map((c) => c.title)).toEqual(['1. 第一张：旧标题', '2. 第二张：新标题']);
    const all = book.chapters.map((c) => c.html).join('\n');
    expect(all).not.toContain('旧的要点');
    expect(all).not.toContain('母版');
  });

  it('combines outline text with free text boxes of the same slide', () => {
    const first = book.chapters[0]!.html;
    expect(first).toContain('<p>副标题行</p>');
    expect(first).toContain('<p>A 页的自由文本框</p>');
    expect(first).not.toContain('B 页');
  });

  it('splits paragraphs and soft line breaks, and decodes 8-bit text', () => {
    const second = book.chapters[1]!.html;
    expect(second).toContain('<li>要点一</li>');
    expect(second).toContain('<li>要点二<br/>同一段里换行</li>');
    expect(second).toContain('<li>Latin-1 café</li>');
    expect(second).toContain('<p>B 页的自由文本框</p>');
  });

  it('rejects files that are not presentations', () => {
    expect(() => pptToBook(new TextEncoder().encode('not an ole file'))).toThrow();
    expect(() => pptToBook(fixture('office-sample.xls'))).toThrow(/PowerPoint/);
  });
});
