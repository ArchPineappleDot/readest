/**
 * Excel 工作簿（.xlsx / .xls）转成可翻页阅读的章节。
 *
 * 每个可见工作表变成一章（行很多时按行分章），单元格保留合并关系；数值、
 * 日期、百分比按单元格格式显示成 Excel 里看到的样子。公式取文件里缓存的结果，
 * 不重新计算；图表、图片、批注、条件格式等不处理。
 *
 * - xlsx：zip + XML，用 fflate 解包、DOMParser 解析。
 * - xls ：OLE 容器里的 BIFF8（Excel 97–2003）记录流，手写解析；BIFF5 只支持文字和数字。
 */

import { strFromU8, unzipSync } from 'fflate';
import { CfbParseError, CompoundFile } from './cfb';
import { formatCellNumber, isDateFormat } from './officeFormat';
import {
  attr,
  childrenByName,
  decodeBytes,
  elementsByName,
  firstChild,
  isChineseText,
  type OfficeBook,
  type OfficeChapter,
  OfficeParseError,
  parseXml,
  textToHtml,
} from './officeBook';

/** 一张表最多读多少列、多少行，防止把整张 100 万行的流水账塞进内存。 */
const MAX_COLUMNS = 200;
const MAX_ROWS = 50_000;
/** 一章里放多少行：太长的表在阅读器里分页会很慢。 */
const ROWS_PER_CHAPTER = 300;

interface Cell {
  text: string;
  /** 数值（右对齐显示）；日期、文字都是 false。 */
  numeric: boolean;
}

interface MergeRange {
  row: number;
  col: number;
  rows: number;
  cols: number;
}

export interface SheetData {
  name: string;
  cells: Map<number, Map<number, Cell>>;
  merges: MergeRange[];
  hiddenRows: Set<number>;
  hiddenCols: Set<number>;
  /** 读到行数上限后停止，提示用户后面还有内容。 */
  truncated: boolean;
}

const newSheet = (name: string): SheetData => ({
  name,
  cells: new Map(),
  merges: [],
  hiddenRows: new Set(),
  hiddenCols: new Set(),
  truncated: false,
});

const putCell = (sheet: SheetData, row: number, col: number, cell: Cell): boolean => {
  if (col >= MAX_COLUMNS) return true;
  if (row >= MAX_ROWS) {
    sheet.truncated = true;
    return false;
  }
  if (!cell.text) return true;
  let line = sheet.cells.get(row);
  if (!line) {
    line = new Map();
    sheet.cells.set(row, line);
  }
  line.set(col, cell);
  return true;
};

/* ------------------------------------------------------------------ */
/* xlsx                                                                */
/* ------------------------------------------------------------------ */

const XLSX_WANTED =
  /^(\[Content_Types\]\.xml|xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|worksheets\/[^/]+\.xml|chartsheets\/[^/]+\.xml))$/;

/** `A1` → 列号 0；`AB12` → 27。 */
const columnOf = (ref: string): number => {
  let n = 0;
  for (const ch of ref) {
    const code = ch.charCodeAt(0);
    if (code >= 65 && code <= 90) n = n * 26 + (code - 64);
    else if (code >= 97 && code <= 122) n = n * 26 + (code - 96);
    else break;
  }
  return n - 1;
};

const rowOf = (ref: string): number => Number(/\d+/.exec(ref)?.[0] ?? 0) - 1;

/** 相对 `base` 所在目录解析 rels 里的 Target。 */
const resolveZipPath = (baseDir: string, target: string): string => {
  if (target.startsWith('/')) return target.slice(1);
  const parts = `${baseDir}/${target}`.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '..') out.pop();
    else if (part && part !== '.') out.push(part);
  }
  return out.join('/');
};

/** `<si>` / `<is>` 里的文字：拼接所有 `<t>`，跳过拼音注释 `<rPh>`。 */
const richText = (el: Element | undefined): string => {
  if (!el) return '';
  let out = '';
  for (const child of Array.from(el.children)) {
    if (child.localName === 't') out += child.textContent ?? '';
    else if (child.localName === 'r') out += firstChild(child, 't')?.textContent ?? '';
  }
  return out;
};

const parseRange = (ref: string): MergeRange | null => {
  const [from, to] = ref.split(':');
  if (!from || !to) return null;
  const row = rowOf(from);
  const col = columnOf(from);
  const rows = rowOf(to) - row + 1;
  const cols = columnOf(to) - col + 1;
  if (row < 0 || col < 0 || rows < 1 || cols < 1) return null;
  return { row, col, rows, cols };
};

export const parseXlsx = (bytes: Uint8Array): SheetData[] => {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, { filter: (file) => XLSX_WANTED.test(file.name) });
  } catch (err) {
    throw new OfficeParseError(`Not a valid xlsx archive: ${String(err)}`);
  }
  const read = (name: string): string | undefined => {
    const data = files[name];
    return data ? strFromU8(data) : undefined;
  };

  const workbookXml = read('xl/workbook.xml');
  if (!workbookXml) throw new OfficeParseError('Missing xl/workbook.xml');
  const workbook = parseXml(workbookXml, 'xl/workbook.xml');
  const date1904 = ['1', 'true'].includes(
    (elementsByName(workbook, 'workbookPr')[0]?.getAttribute('date1904') ?? '').toLowerCase(),
  );

  const relsXml = read('xl/_rels/workbook.xml.rels');
  const targets = new Map<string, string>();
  if (relsXml) {
    for (const rel of elementsByName(parseXml(relsXml, 'workbook.xml.rels'), 'Relationship')) {
      const id = rel.getAttribute('Id');
      const target = rel.getAttribute('Target');
      if (id && target) targets.set(id, resolveZipPath('xl', target));
    }
  }

  const sharedXml = read('xl/sharedStrings.xml');
  const shared = sharedXml
    ? elementsByName(parseXml(sharedXml, 'sharedStrings.xml'), 'si').map((si) => richText(si))
    : [];

  const formats = new Map<number, string>();
  const xfFormat: number[] = [];
  const stylesXml = read('xl/styles.xml');
  if (stylesXml) {
    const styles = parseXml(stylesXml, 'styles.xml');
    for (const fmt of elementsByName(styles, 'numFmt')) {
      const id = Number(fmt.getAttribute('numFmtId'));
      const code = fmt.getAttribute('formatCode');
      if (code) formats.set(id, code);
    }
    const cellXfs = elementsByName(styles, 'cellXfs')[0];
    if (cellXfs) {
      for (const xf of childrenByName(cellXfs, 'xf')) {
        xfFormat.push(Number(xf.getAttribute('numFmtId') ?? 0));
      }
    }
  }

  const sheets: SheetData[] = [];
  for (const entry of elementsByName(workbook, 'sheet')) {
    const state = entry.getAttribute('state');
    if (state === 'hidden' || state === 'veryHidden') continue;
    const path = targets.get(attr(entry, 'id') ?? '');
    const xml = path ? read(path) : undefined;
    if (!path || !xml) continue; // 图表工作表之类，没有单元格
    const sheet = newSheet(entry.getAttribute('name') ?? `Sheet${sheets.length + 1}`);
    const doc = parseXml(xml, path);

    for (const col of elementsByName(doc, 'col')) {
      if (!['1', 'true'].includes(col.getAttribute('hidden') ?? '')) continue;
      const min = Number(col.getAttribute('min') ?? 0) - 1;
      const max = Math.min(Number(col.getAttribute('max') ?? 0) - 1, MAX_COLUMNS - 1);
      for (let c = min; c <= max; c++) sheet.hiddenCols.add(c);
    }

    let rowCursor = -1;
    rows: for (const rowEl of elementsByName(doc, 'row')) {
      const rowAttr = rowEl.getAttribute('r');
      const row = rowAttr ? Number(rowAttr) - 1 : rowCursor + 1;
      rowCursor = row;
      if (['1', 'true'].includes(rowEl.getAttribute('hidden') ?? '')) sheet.hiddenRows.add(row);

      let colCursor = -1;
      for (const c of childrenByName(rowEl, 'c')) {
        const ref = c.getAttribute('r');
        const col = ref ? columnOf(ref) : colCursor + 1;
        colCursor = col;
        const type = c.getAttribute('t');
        const raw = firstChild(c, 'v')?.textContent ?? '';
        let cell: Cell;
        switch (type) {
          case 's':
            cell = { text: shared[Number(raw)] ?? '', numeric: false };
            break;
          case 'inlineStr':
            cell = { text: richText(firstChild(c, 'is')), numeric: false };
            break;
          case 'b':
            cell = { text: raw === '1' ? 'TRUE' : 'FALSE', numeric: false };
            break;
          case 'str':
          case 'e':
          case 'd':
            cell = { text: raw, numeric: false };
            break;
          default: {
            const value = Number(raw);
            if (raw === '' || Number.isNaN(value)) {
              cell = { text: raw, numeric: false };
              break;
            }
            const builtinId = xfFormat[Number(c.getAttribute('s') ?? 0)];
            const code = builtinId !== undefined ? formats.get(builtinId) : undefined;
            cell = {
              text: formatCellNumber(value, code, builtinId, date1904),
              numeric: !isDateFormat(code, builtinId),
            };
          }
        }
        if (!putCell(sheet, row, col, cell)) break rows;
      }
    }

    for (const merge of elementsByName(doc, 'mergeCell')) {
      const range = parseRange(merge.getAttribute('ref') ?? '');
      if (range) sheet.merges.push(range);
    }
    sheets.push(sheet);
  }
  return sheets;
};

/* ------------------------------------------------------------------ */
/* xls（BIFF8 / BIFF5）                                                 */
/* ------------------------------------------------------------------ */

const REC = {
  EOF: 0x000a,
  BOF: 0x0809,
  CONTINUE: 0x003c,
  DATEMODE: 0x0022,
  CODEPAGE: 0x0042,
  FORMAT: 0x041e,
  XF: 0x00e0,
  BOUNDSHEET: 0x0085,
  SST: 0x00fc,
  ROW: 0x0208,
  COLINFO: 0x007d,
  LABELSST: 0x00fd,
  LABEL: 0x0204,
  NUMBER: 0x0203,
  RK: 0x027e,
  MULRK: 0x00bd,
  BOOLERR: 0x0205,
  FORMULA: 0x0006,
  STRING: 0x0207,
  MERGEDCELLS: 0x00e5,
} as const;

const ERROR_CODES: Record<number, string> = {
  0: '#NULL!',
  7: '#DIV/0!',
  15: '#VALUE!',
  23: '#REF!',
  29: '#NAME?',
  36: '#NUM!',
  42: '#N/A',
};

const CODEPAGE_ENCODINGS: Record<number, string> = {
  932: 'shift_jis',
  936: 'gbk',
  949: 'euc-kr',
  950: 'big5',
  1250: 'windows-1250',
  1251: 'windows-1251',
  1252: 'windows-1252',
  1253: 'windows-1253',
  1254: 'windows-1254',
  1255: 'windows-1255',
  1256: 'windows-1256',
  1257: 'windows-1257',
  1258: 'windows-1258',
  10000: 'macintosh',
};

interface BiffRecord {
  id: number;
  data: Uint8Array;
  /** 下一条记录在流里的位置。 */
  next: number;
}

const readRecord = (stream: Uint8Array, pos: number): BiffRecord | null => {
  if (pos + 4 > stream.length) return null;
  const id = stream[pos]! | (stream[pos + 1]! << 8);
  const length = stream[pos + 2]! | (stream[pos + 3]! << 8);
  const end = Math.min(pos + 4 + length, stream.length);
  return { id, data: stream.subarray(pos + 4, end), next: pos + 4 + length };
};

/** 按块读取：SST 的字符串可能被 CONTINUE 记录从中间截断。 */
class ChunkReader {
  private chunk = 0;
  private pos = 0;

  constructor(private readonly chunks: Uint8Array[]) {}

  private advance(): boolean {
    while (this.chunk < this.chunks.length && this.pos >= this.chunks[this.chunk]!.length) {
      this.chunk++;
      this.pos = 0;
    }
    return this.chunk < this.chunks.length;
  }

  get done(): boolean {
    return !this.advance();
  }

  u8(): number {
    if (!this.advance()) throw new OfficeParseError('Unexpected end of SST');
    return this.chunks[this.chunk]![this.pos++]!;
  }

  u16(): number {
    return this.u8() | (this.u8() << 8);
  }

  u32(): number {
    return (this.u16() | (this.u16() << 16)) >>> 0;
  }

  skip(count: number): void {
    let remaining = count;
    while (remaining > 0 && this.advance()) {
      const take = Math.min(remaining, this.chunks[this.chunk]!.length - this.pos);
      this.pos += take;
      remaining -= take;
    }
  }

  /** 读 cch 个字符；字符串跨块时，下一块开头有一个字节说明后面是 8 位还是 16 位。 */
  chars(cch: number, wide: boolean): string {
    let out = '';
    let remaining = cch;
    let isWide = wide;
    while (remaining > 0) {
      if (this.chunk >= this.chunks.length) break;
      if (this.pos >= this.chunks[this.chunk]!.length) {
        this.chunk++;
        this.pos = 0;
        if (this.chunk >= this.chunks.length) break;
        isWide = (this.chunks[this.chunk]![this.pos++]! & 1) === 1;
      }
      const buf = this.chunks[this.chunk]!;
      const width = isWide ? 2 : 1;
      const count = Math.min(remaining, Math.floor((buf.length - this.pos) / width));
      if (count <= 0) break;
      out += decodeChars(buf, this.pos, count, isWide);
      this.pos += count * width;
      remaining -= count;
    }
    return out;
  }
}

const decodeChars = (buf: Uint8Array, start: number, count: number, wide: boolean): string => {
  let out = '';
  for (let i = 0; i < count; i++) {
    out += String.fromCharCode(
      wide ? buf[start + i * 2]! | (buf[start + i * 2 + 1]! << 8) : buf[start + i]!,
    );
  }
  return out;
};

const readSst = (chunks: Uint8Array[]): string[] => {
  const reader = new ChunkReader(chunks);
  reader.u32(); // 引用总数
  const unique = reader.u32();
  const strings: string[] = [];
  for (let i = 0; i < unique && !reader.done; i++) {
    const cch = reader.u16();
    const flags = reader.u8();
    const runs = flags & 0x08 ? reader.u16() : 0;
    const extSize = flags & 0x04 ? reader.u32() : 0;
    strings.push(reader.chars(cch, (flags & 0x01) !== 0));
    reader.skip(runs * 4);
    reader.skip(extSize);
  }
  return strings;
};

/** BIFF8 的 XLUnicodeString：长度（1 或 2 字节）+ 标志 + 字符。 */
const readUnicodeString = (
  data: Uint8Array,
  offset: number,
  lengthBytes: 1 | 2,
): { text: string; next: number } => {
  const cch = lengthBytes === 1 ? data[offset]! : data[offset]! | (data[offset + 1]! << 8);
  const flagsAt = offset + lengthBytes;
  const flags = data[flagsAt] ?? 0;
  let pos = flagsAt + 1;
  const runs = flags & 0x08 ? data[pos]! | (data[pos + 1]! << 8) : 0;
  if (flags & 0x08) pos += 2;
  const extSize =
    flags & 0x04 ? new DataView(data.buffer, data.byteOffset + pos, 4).getUint32(0, true) : 0;
  if (flags & 0x04) pos += 4;
  const wide = (flags & 0x01) !== 0;
  const available = Math.floor((data.length - pos) / (wide ? 2 : 1));
  const count = Math.min(cch, available);
  const text = decodeChars(data, pos, count, wide);
  return { text, next: pos + count * (wide ? 2 : 1) + runs * 4 + extSize };
};

/** RK 压缩数字：低 2 位是标志，高 30 位是整数或 IEEE 双精度的高位。 */
const decodeRk = (rk: number): number => {
  let value: number;
  if (rk & 0x02) {
    value = (rk | 0) >> 2;
  } else {
    const buffer = new DataView(new ArrayBuffer(8));
    buffer.setUint32(4, (rk & 0xfffffffc) >>> 0, true);
    value = buffer.getFloat64(0, true);
  }
  return rk & 0x01 ? value / 100 : value;
};

interface XlsGlobals {
  biff8: boolean;
  encoding: string;
  date1904: boolean;
  formats: Map<number, string>;
  xfFormat: number[];
  sheets: { name: string; position: number }[];
  sst: string[];
}

const readXlsGlobals = (stream: Uint8Array): XlsGlobals => {
  const globals: XlsGlobals = {
    biff8: true,
    encoding: 'windows-1252',
    date1904: false,
    formats: new Map(),
    xfFormat: [],
    sheets: [],
    sst: [],
  };
  let pos = 0;
  let depth = 0;
  for (let rec = readRecord(stream, pos); rec; rec = readRecord(stream, pos)) {
    pos = rec.next;
    const { id, data } = rec;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (id === REC.BOF) {
      if (depth === 0) {
        const version = view.getUint16(0, true);
        if (version < 0x0500) throw new OfficeParseError('Excel 2–4 workbooks are not supported');
        globals.biff8 = version >= 0x0600;
      }
      depth++;
    } else if (id === REC.EOF) {
      depth--;
      if (depth <= 0) break;
    } else if (depth === 1) {
      if (id === REC.DATEMODE) globals.date1904 = view.getUint16(0, true) === 1;
      else if (id === REC.CODEPAGE) {
        globals.encoding = CODEPAGE_ENCODINGS[view.getUint16(0, true)] ?? 'windows-1252';
      } else if (id === REC.FORMAT) {
        const formatId = view.getUint16(0, true);
        globals.formats.set(
          formatId,
          globals.biff8
            ? readUnicodeString(data, 2, 2).text
            : decodeBytes(data.subarray(3, 3 + data[2]!), globals.encoding),
        );
      } else if (id === REC.XF) {
        globals.xfFormat.push(view.getUint16(2, true));
      } else if (id === REC.BOUNDSHEET) {
        const sheetType = data[5]!;
        const hidden = data[4]! !== 0;
        if (sheetType !== 0 || hidden) continue; // 图表、宏表、隐藏表
        const name = globals.biff8
          ? readUnicodeString(data, 6, 1).text
          : decodeBytes(data.subarray(7, 7 + data[6]!), globals.encoding);
        globals.sheets.push({ name, position: view.getUint32(0, true) });
      } else if (id === REC.SST) {
        const chunks = [data];
        for (
          let next = readRecord(stream, pos);
          next?.id === REC.CONTINUE;
          next = readRecord(stream, pos)
        ) {
          chunks.push(next.data);
          pos = next.next;
        }
        globals.sst = readSst(chunks);
      }
    }
  }
  return globals;
};

const readXlsSheet = (
  stream: Uint8Array,
  globals: XlsGlobals,
  name: string,
  start: number,
): SheetData => {
  const sheet = newSheet(name);
  let pos = start;
  let depth = 0;
  let formulaCell: { row: number; col: number; numeric: boolean } | null = null;

  const numberText = (value: number, xf: number) => {
    const formatId = globals.xfFormat[xf];
    const code = formatId !== undefined ? globals.formats.get(formatId) : undefined;
    return {
      text: formatCellNumber(value, code, formatId, globals.date1904),
      numeric: !isDateFormat(code, formatId),
    };
  };

  for (let rec = readRecord(stream, pos); rec; rec = readRecord(stream, pos)) {
    pos = rec.next;
    const { id, data } = rec;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (id === REC.BOF) {
      depth++;
      continue;
    }
    if (id === REC.EOF) {
      depth--;
      if (depth <= 0) break;
      continue;
    }
    // 嵌入的图表等子流里的记录和单元格无关
    if (depth !== 1) continue;

    switch (id) {
      case REC.ROW: {
        if (data.length >= 14 && view.getUint16(12, true) & 0x20) {
          sheet.hiddenRows.add(view.getUint16(0, true));
        }
        break;
      }
      case REC.COLINFO: {
        if (data.length >= 10 && view.getUint16(8, true) & 0x01) {
          const last = Math.min(view.getUint16(2, true), MAX_COLUMNS - 1);
          for (let c = view.getUint16(0, true); c <= last; c++) sheet.hiddenCols.add(c);
        }
        break;
      }
      case REC.LABELSST: {
        const text = globals.sst[view.getUint32(6, true)] ?? '';
        if (
          !putCell(sheet, view.getUint16(0, true), view.getUint16(2, true), {
            text,
            numeric: false,
          })
        ) {
          return sheet;
        }
        break;
      }
      case REC.LABEL: {
        const length = view.getUint16(6, true);
        const text = globals.biff8
          ? readUnicodeString(data, 6, 2).text
          : decodeBytes(data.subarray(8, 8 + length), globals.encoding);
        if (
          !putCell(sheet, view.getUint16(0, true), view.getUint16(2, true), {
            text,
            numeric: false,
          })
        ) {
          return sheet;
        }
        break;
      }
      case REC.NUMBER: {
        const cell = numberText(view.getFloat64(6, true), view.getUint16(4, true));
        if (!putCell(sheet, view.getUint16(0, true), view.getUint16(2, true), cell)) return sheet;
        break;
      }
      case REC.RK: {
        const cell = numberText(decodeRk(view.getUint32(6, true)), view.getUint16(4, true));
        if (!putCell(sheet, view.getUint16(0, true), view.getUint16(2, true), cell)) return sheet;
        break;
      }
      case REC.MULRK: {
        const row = view.getUint16(0, true);
        const first = view.getUint16(2, true);
        const count = Math.floor((data.length - 6) / 6);
        for (let i = 0; i < count; i++) {
          const at = 4 + i * 6;
          const cell = numberText(decodeRk(view.getUint32(at + 2, true)), view.getUint16(at, true));
          if (!putCell(sheet, row, first + i, cell)) return sheet;
        }
        break;
      }
      case REC.BOOLERR: {
        const value = data[6]!;
        const text = data[7] ? (ERROR_CODES[value] ?? '#ERR') : value ? 'TRUE' : 'FALSE';
        if (
          !putCell(sheet, view.getUint16(0, true), view.getUint16(2, true), {
            text,
            numeric: false,
          })
        ) {
          return sheet;
        }
        break;
      }
      case REC.FORMULA: {
        const row = view.getUint16(0, true);
        const col = view.getUint16(2, true);
        formulaCell = null;
        if (view.getUint16(12, true) === 0xffff) {
          const kind = data[6]!;
          if (kind === 0)
            formulaCell = { row, col, numeric: false }; // 结果在后面的 STRING 记录里
          else if (kind === 1) {
            if (!putCell(sheet, row, col, { text: data[8] ? 'TRUE' : 'FALSE', numeric: false }))
              return sheet;
          } else if (kind === 2) {
            if (
              !putCell(sheet, row, col, { text: ERROR_CODES[data[8]!] ?? '#ERR', numeric: false })
            ) {
              return sheet;
            }
          }
        } else if (
          !putCell(sheet, row, col, numberText(view.getFloat64(6, true), view.getUint16(4, true)))
        ) {
          return sheet;
        }
        break;
      }
      case REC.STRING: {
        if (!formulaCell) break;
        const text = globals.biff8
          ? readUnicodeString(data, 0, 2).text
          : decodeBytes(data.subarray(2, 2 + view.getUint16(0, true)), globals.encoding);
        if (!putCell(sheet, formulaCell.row, formulaCell.col, { text, numeric: false }))
          return sheet;
        formulaCell = null;
        break;
      }
      case REC.MERGEDCELLS: {
        const count = view.getUint16(0, true);
        for (let i = 0; i < count && 2 + i * 8 + 8 <= data.length; i++) {
          const at = 2 + i * 8;
          const rowFirst = view.getUint16(at, true);
          const rowLast = view.getUint16(at + 2, true);
          const colFirst = view.getUint16(at + 4, true);
          const colLast = view.getUint16(at + 6, true);
          sheet.merges.push({
            row: rowFirst,
            col: colFirst,
            rows: rowLast - rowFirst + 1,
            cols: colLast - colFirst + 1,
          });
        }
        break;
      }
      default:
    }
  }
  return sheet;
};

export const parseXls = (bytes: Uint8Array): SheetData[] => {
  let stream: Uint8Array | null;
  try {
    const file = new CompoundFile(bytes);
    stream = file.stream('Workbook') ?? file.stream('Book');
  } catch (err) {
    if (err instanceof CfbParseError) throw new OfficeParseError(err.message);
    throw err;
  }
  if (!stream) throw new OfficeParseError('Missing Workbook stream');
  const globals = readXlsGlobals(stream);
  return globals.sheets.map((entry) => readXlsSheet(stream, globals, entry.name, entry.position));
};

/* ------------------------------------------------------------------ */
/* 工作表 → 章节                                                        */
/* ------------------------------------------------------------------ */

export const SPREADSHEET_CSS = `
table.sheet { border-collapse: collapse; width: 100%; font-size: 0.85em; line-height: 1.35;
  text-align: left; margin: 0.5em 0; }
table.sheet th, table.sheet td { border: 1px solid #999; padding: 0.15em 0.4em; text-align: left;
  vertical-align: top; overflow-wrap: anywhere; word-break: break-word; }
table.sheet th { font-weight: bold; background: rgba(128, 128, 128, 0.2); }
table.sheet td.n { text-align: right; }
p.sheet-note { font-size: 0.85em; opacity: 0.7; }
`;

/** 第一个大于等于 target 的下标（数组升序）。 */
const lowerBound = (sorted: number[], target: number): number => {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

const sheetToChapters = (sheet: SheetData, chinese: boolean): OfficeChapter[] => {
  const hasText = (line: Map<number, Cell>) =>
    Array.from(line.keys()).some((col) => !sheet.hiddenCols.has(col));
  const rows = Array.from(sheet.cells.entries())
    .filter(([row, line]) => !sheet.hiddenRows.has(row) && hasText(line))
    .map(([row]) => row)
    .sort((a, b) => a - b);
  if (rows.length === 0) return [];

  const columnSet = new Set<number>();
  for (const row of rows) {
    for (const col of sheet.cells.get(row)!.keys()) {
      if (!sheet.hiddenCols.has(col)) columnSet.add(col);
    }
  }
  const columns = Array.from(columnSet).sort((a, b) => a - b);
  const rowSet = new Set(rows);

  // 合并区域：起点 → 范围；区域内其余单元格 → 起点
  const startOf = new Map<string, MergeRange>();
  const coveredBy = new Map<string, MergeRange>();
  for (const merge of sheet.merges) {
    startOf.set(`${merge.row},${merge.col}`, merge);
    const rowEnd = merge.row + merge.rows - 1;
    const colEnd = merge.col + merge.cols - 1;
    for (let i = lowerBound(rows, merge.row); i < rows.length && rows[i]! <= rowEnd; i++) {
      for (
        let j = lowerBound(columns, merge.col);
        j < columns.length && columns[j]! <= colEnd;
        j++
      ) {
        if (rows[i] !== merge.row || columns[j] !== merge.col) {
          coveredBy.set(`${rows[i]},${columns[j]}`, merge);
        }
      }
    }
  }

  const chapters: OfficeChapter[] = [];
  const chunkCount = Math.ceil(rows.length / ROWS_PER_CHAPTER);
  for (let chunk = 0; chunk < chunkCount; chunk++) {
    const chunkRows = rows.slice(chunk * ROWS_PER_CHAPTER, (chunk + 1) * ROWS_PER_CHAPTER);
    const first = chunkRows[0]!;
    const last = chunkRows[chunkRows.length - 1]!;
    const inChunk = (row: number) => row >= first && row <= last && rowSet.has(row);

    const body = chunkRows
      .map((row) => {
        const isHeader = chunk === 0 && row === rows[0] && rows.length > 1;
        const tag = isHeader ? 'th' : 'td';
        const cells = columns
          .map((col) => {
            const key = `${row},${col}`;
            const covering = coveredBy.get(key);
            if (covering) {
              // 起点在本章里就由起点的 rowspan/colspan 占位；否则补一个空格子保持列对齐
              const startShown = inChunk(covering.row) && columnSet.has(covering.col);
              return startShown ? '' : `<${tag}></${tag}>`;
            }
            const cell = sheet.cells.get(row)?.get(col);
            const merge = startOf.get(key);
            let spans = '';
            if (merge) {
              const rowEnd = merge.row + merge.rows - 1;
              const colEnd = merge.col + merge.cols - 1;
              const rowSpan = chunkRows.filter((r) => r >= merge.row && r <= rowEnd).length;
              const colSpan = columns.filter((c) => c >= merge.col && c <= colEnd).length;
              if (rowSpan > 1) spans += ` rowspan="${rowSpan}"`;
              if (colSpan > 1) spans += ` colspan="${colSpan}"`;
            }
            const cls = cell?.numeric && !isHeader ? ' class="n"' : '';
            return `<${tag}${spans}${cls}>${cell ? textToHtml(cell.text) : ''}</${tag}>`;
          })
          .join('');
        return `<tr>${cells}</tr>`;
      })
      .join('\n');

    const title =
      chunkCount > 1
        ? `${sheet.name} · ${chunk * ROWS_PER_CHAPTER + 1}–${chunk * ROWS_PER_CHAPTER + chunkRows.length}`
        : sheet.name;
    const note =
      sheet.truncated && chunk === chunkCount - 1
        ? `<p class="sheet-note">${
            chinese
              ? `这张表很长，只显示了前 ${MAX_ROWS} 行。`
              : `This sheet is very long; only the first ${MAX_ROWS} rows are shown.`
          }</p>`
        : '';
    chapters.push({
      title,
      html: `<h1>${textToHtml(title)}</h1>\n<table class="sheet"><tbody>\n${body}\n</tbody></table>${note}`,
    });
  }
  return chapters;
};

export const spreadsheetToBook = (sheets: SheetData[]): OfficeBook => {
  const sample = sheets
    .flatMap((sheet) => Array.from(sheet.cells.values()).slice(0, 20))
    .flatMap((line) => Array.from(line.values()).slice(0, 10))
    .map((cell) => cell.text)
    .join('');
  const chinese = isChineseText(sample);
  const chapters = sheets.flatMap((sheet) => sheetToChapters(sheet, chinese));
  if (chapters.length === 0) throw new OfficeParseError('Workbook has no readable cells');
  return { chapters, images: [], css: SPREADSHEET_CSS };
};

export const xlsxToBook = (bytes: Uint8Array): OfficeBook => spreadsheetToBook(parseXlsx(bytes));
export const xlsToBook = (bytes: Uint8Array): OfficeBook => spreadsheetToBook(parseXls(bytes));

/** 供测试和调试：不带格式的纯文本预览。 */
export const sheetText = (sheet: SheetData): string[][] =>
  Array.from(sheet.cells.entries())
    .sort(([a], [b]) => a - b)
    .map(([, line]) =>
      Array.from(line.entries())
        .sort(([a], [b]) => a - b)
        .map(([, cell]) => cell.text),
    );
