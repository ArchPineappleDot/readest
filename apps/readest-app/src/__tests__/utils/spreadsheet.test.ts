import { readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';
import { parseXls, parseXlsx, sheetText, xlsToBook, xlsxToBook } from '@/utils/spreadsheet';

const fixture = (name: string) =>
  new Uint8Array(readFileSync(resolve(__dirname, `../fixtures/data/${name}`)));

// 两份样本内容相同，分别由 openpyxl（xlsx）和 xlwt（xls）生成；
// 见 scripts/gen-office-fixtures.py。
const expectedSalesSheet = [
  ['2024 年销售报表'],
  // 最后一格在隐藏列里：解析时保留，渲染成表格时才去掉
  ['产品', '数量', '单价', '占比', '日期', '隐藏列'],
  ['苹果', '120', '1,234.50', '25.6%', '2024年3月15日'],
  ['香蕉 & <梨>', '8', '0.3', '50%', '2024-12-31 18:30'],
];

describe('xlsx workbooks', () => {
  const sheets = parseXlsx(fixture('office-sample.xlsx'));

  it('reads visible sheets in order and skips hidden ones', () => {
    expect(sheets.map((s) => s.name)).toEqual(['销售表', 'Summary', '空表']);
  });

  it('formats numbers, percentages and dates the way Excel shows them', () => {
    const rows = sheetText(sheets[0]!);
    expect(rows.slice(0, 4)).toEqual(expectedSalesSheet);
    expect(rows[4]).toEqual(['含换行\n的单元格', 'TRUE']);
  });

  it('keeps cached formula results out when the file has none', () => {
    expect(sheetText(sheets[1]!)).toEqual([['Total'], ['Note', 'second sheet']]);
  });

  it('remembers hidden rows, hidden columns and merges', () => {
    expect(sheets[0]!.hiddenRows.has(5)).toBe(true);
    expect(sheets[0]!.hiddenCols.has(6)).toBe(true);
    expect(sheets[0]!.merges).toEqual([{ row: 0, col: 0, rows: 1, cols: 5 }]);
  });

  it('renders one chapter per non-empty sheet as an HTML table', () => {
    const book = xlsxToBook(fixture('office-sample.xlsx'));
    expect(book.chapters.map((c) => c.title)).toEqual(['销售表', 'Summary']);
    const html = book.chapters[0]!.html;
    expect(html).toContain('<table class="sheet">');
    expect(html).toContain('<th colspan="5">2024 年销售报表</th>');
    expect(html).toContain('<td class="n">120</td>');
    expect(html).toContain('<td>香蕉 &amp; &lt;梨&gt;</td>');
    expect(html).toContain('含换行<br/>的单元格');
    expect(html).not.toContain('隐藏行');
    expect(html).not.toContain('隐藏列');
    expect(html).not.toContain('不应该出现');
    expect(book.css).toContain('table.sheet');
  });

  it('rejects files that are not workbooks', () => {
    expect(() => parseXlsx(new TextEncoder().encode('not a zip'))).toThrow();
    expect(() => parseXlsx(fixture('office-sample.pptx'))).toThrow(/workbook/);
  });
});

describe('xls workbooks (BIFF8)', () => {
  const sheets = parseXls(fixture('office-sample.xls'));

  it('reads visible sheets in order and skips hidden ones', () => {
    expect(sheets.map((s) => s.name)).toEqual(['销售表', '长表']);
  });

  it('reads the same content as the xlsx version', () => {
    const rows = sheetText(sheets[0]!);
    expect(rows.slice(0, 4)).toEqual(expectedSalesSheet);
    expect(rows[4]).toEqual(['TRUE']);
  });

  it('remembers hidden rows, hidden columns and merges', () => {
    expect(sheets[0]!.hiddenRows.has(5)).toBe(true);
    expect(sheets[0]!.hiddenCols.has(6)).toBe(true);
    expect(sheets[0]!.merges).toEqual([{ row: 0, col: 0, rows: 1, cols: 5 }]);
  });

  it('reads a shared string table split across CONTINUE records', () => {
    const rows = sheetText(sheets[1]!);
    expect(rows).toHaveLength(800);
    for (let i = 0; i < 800; i++) {
      const text = i % 2 === 0 ? `条目${i} 中文内容` : `item ${i} plain ascii text`;
      expect(rows[i]).toEqual([text, String(i)]);
    }
  });

  it('splits long sheets into several chapters', () => {
    const book = xlsToBook(fixture('office-sample.xls'));
    expect(book.chapters.map((c) => c.title)).toEqual([
      '销售表',
      '长表 · 1–300',
      '长表 · 301–600',
      '长表 · 601–800',
    ]);
    expect(book.chapters[3]!.html).toContain('item 799 plain ascii text');
    expect(book.chapters[1]!.html).not.toContain('item 799 plain ascii text');
  });

  it('rejects files that are not workbooks', () => {
    expect(() => parseXls(new TextEncoder().encode('not an ole file'))).toThrow();
    expect(() => parseXls(fixture('office-sample.ppt'))).toThrow(/Workbook/);
  });
});
