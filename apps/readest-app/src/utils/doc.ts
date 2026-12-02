/**
 * Word 97–2003（.doc）正文提取。
 *
 * .doc 是 OLE 复合文档（CFB）：正文字符在 WordDocument 流里，按 Table 流中
 * Clx 的 piece table 分段存放，每段要么是 cp1252 的单字节、要么是 UTF-16LE。
 * 这里只取主文档正文（不含脚注、页眉页脚），段落、换行、表格单元格保留为
 * 段落结构；格式、图片和嵌入对象不处理。
 */

const CFB_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ENDOFCHAIN = 0xfffffffe;
const FREESECT = 0xffffffff;
const DIR_ENTRY_SIZE = 128;
const STREAM_TYPE = 2;
const ROOT_TYPE = 5;
const WORD_IDENT = 0xa5ec;
// Word 97 起 nFib ≥ 101；更早的 Word 6/95 结构不同。
const MIN_WORD97_NFIB = 101;

export class DocParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocParseError';
  }
}

export const isCfbFile = (bytes: Uint8Array): boolean =>
  bytes.length >= CFB_SIGNATURE.length && CFB_SIGNATURE.every((b, i) => bytes[i] === b);

interface DirEntry {
  name: string;
  type: number;
  start: number;
  size: number;
}

/** 最小可用的 CFB 读取器：只支持按名字取流。 */
class CompoundFile {
  private readonly view: DataView;
  private readonly sectorSize: number;
  private readonly miniSectorSize: number;
  private readonly miniCutoff: number;
  private readonly fat: Uint32Array;
  private readonly entries: DirEntry[];
  private miniFat: Uint32Array | null = null;
  private miniStream: Uint8Array | null = null;

  constructor(private readonly bytes: Uint8Array) {
    if (!isCfbFile(bytes) || bytes.length < 512) {
      throw new DocParseError('Not an OLE compound document');
    }
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const sectorShift = this.view.getUint16(0x1e, true);
    const miniShift = this.view.getUint16(0x20, true);
    if (sectorShift < 7 || sectorShift > 16 || miniShift > sectorShift) {
      throw new DocParseError('Corrupted OLE header');
    }
    this.sectorSize = 1 << sectorShift;
    this.miniSectorSize = 1 << miniShift;
    this.miniCutoff = this.view.getUint32(0x38, true);
    this.fat = this.readFat();
    this.entries = this.readDirectory(this.view.getUint32(0x30, true));
  }

  private sectorOffset(sector: number): number {
    return (sector + 1) * this.sectorSize;
  }

  private readFat(): Uint32Array {
    const fatSectorCount = this.view.getUint32(0x2c, true);
    const fatSectors: number[] = [];
    for (let i = 0; i < 109 && fatSectors.length < fatSectorCount; i++) {
      fatSectors.push(this.view.getUint32(0x4c + i * 4, true));
    }
    // 超过 109 个 FAT 扇区时，其余的登记在 DIFAT 扇区链里。
    let difSector = this.view.getUint32(0x44, true);
    const perDif = this.sectorSize / 4 - 1;
    let guard = 0;
    while (fatSectors.length < fatSectorCount && difSector < ENDOFCHAIN) {
      if (++guard > 1_000_000) throw new DocParseError('Corrupted DIFAT chain');
      const base = this.sectorOffset(difSector);
      for (let i = 0; i < perDif && fatSectors.length < fatSectorCount; i++) {
        fatSectors.push(this.u32At(base + i * 4));
      }
      difSector = this.u32At(base + perDif * 4);
    }
    const perSector = this.sectorSize / 4;
    const fat = new Uint32Array(fatSectors.length * perSector);
    fatSectors.forEach((sector, index) => {
      const base = this.sectorOffset(sector);
      for (let i = 0; i < perSector; i++) {
        fat[index * perSector + i] = this.u32At(base + i * 4, FREESECT);
      }
    });
    return fat;
  }

  private u32At(offset: number, fallback?: number): number {
    if (offset + 4 > this.bytes.length) {
      if (fallback !== undefined) return fallback;
      throw new DocParseError('Unexpected end of file');
    }
    return this.view.getUint32(offset, true);
  }

  /** 沿 FAT 链读出整段数据。 */
  private readChain(
    start: number,
    table: Uint32Array,
    unit: number,
    read: (s: number) => Uint8Array,
  ) {
    const chunks: Uint8Array[] = [];
    let sector = start;
    let guard = 0;
    while (sector < ENDOFCHAIN) {
      if (sector >= table.length || ++guard > table.length) {
        throw new DocParseError('Corrupted sector chain');
      }
      chunks.push(read(sector));
      sector = table[sector]!;
    }
    const out = new Uint8Array(chunks.length * unit);
    chunks.forEach((chunk, i) => out.set(chunk, i * unit));
    return out;
  }

  private readRegular(start: number): Uint8Array {
    return this.readChain(start, this.fat, this.sectorSize, (sector) => {
      const offset = this.sectorOffset(sector);
      const chunk = new Uint8Array(this.sectorSize);
      chunk.set(this.bytes.subarray(offset, Math.min(offset + this.sectorSize, this.bytes.length)));
      return chunk;
    });
  }

  private readDirectory(start: number): DirEntry[] {
    const data = this.readRegular(start);
    const view = new DataView(data.buffer);
    const entries: DirEntry[] = [];
    for (let offset = 0; offset + DIR_ENTRY_SIZE <= data.length; offset += DIR_ENTRY_SIZE) {
      const nameLength = Math.min(view.getUint16(offset + 0x40, true), 64);
      const chars: number[] = [];
      for (let i = 0; i + 2 < nameLength; i += 2) chars.push(view.getUint16(offset + i, true));
      entries.push({
        name: String.fromCharCode(...chars),
        type: view.getUint8(offset + 0x42),
        start: view.getUint32(offset + 0x74, true),
        size: view.getUint32(offset + 0x78, true),
      });
    }
    return entries;
  }

  private readMini(start: number): Uint8Array {
    if (!this.miniFat || !this.miniStream) {
      const root = this.entries.find((e) => e.type === ROOT_TYPE);
      if (!root) throw new DocParseError('Missing root entry');
      this.miniStream = this.readRegular(root.start).subarray(0, root.size);
      const miniFatStart = this.view.getUint32(0x3c, true);
      const raw = miniFatStart < ENDOFCHAIN ? this.readRegular(miniFatStart) : new Uint8Array(0);
      this.miniFat = new Uint32Array(raw.buffer, 0, raw.length / 4);
    }
    const stream = this.miniStream;
    return this.readChain(start, this.miniFat, this.miniSectorSize, (sector) => {
      const offset = sector * this.miniSectorSize;
      const chunk = new Uint8Array(this.miniSectorSize);
      chunk.set(stream.subarray(offset, Math.min(offset + this.miniSectorSize, stream.length)));
      return chunk;
    });
  }

  stream(name: string): Uint8Array | null {
    const entry = this.entries.find((e) => e.type === STREAM_TYPE && e.name === name);
    if (!entry) return null;
    const data =
      entry.size < this.miniCutoff ? this.readMini(entry.start) : this.readRegular(entry.start);
    return data.subarray(0, entry.size);
  }
}

/** 主文档的字符（含 Word 控制字符），按 piece table 拼接。 */
const readMainDocumentChars = (file: CompoundFile): string => {
  const wordDocument = file.stream('WordDocument');
  if (!wordDocument || wordDocument.length < 0x1aa) {
    throw new DocParseError('Not a Word document');
  }
  const fib = new DataView(wordDocument.buffer, wordDocument.byteOffset, wordDocument.byteLength);
  if (fib.getUint16(0, true) !== WORD_IDENT) throw new DocParseError('Not a Word document');
  if (fib.getUint16(2, true) < MIN_WORD97_NFIB) {
    throw new DocParseError('Word 6/95 documents are not supported');
  }
  const flags = fib.getUint16(0x0a, true);
  if (flags & 0x0100) throw new DocParseError('Encrypted Word documents are not supported');

  const table = file.stream(flags & 0x0200 ? '1Table' : '0Table');
  if (!table) throw new DocParseError('Missing Word table stream');
  const ccpText = fib.getUint32(0x4c, true);
  const fcClx = fib.getUint32(0x1a2, true);
  const lcbClx = fib.getUint32(0x1a6, true);
  if (!lcbClx || fcClx + lcbClx > table.length) throw new DocParseError('Missing piece table');

  const tableView = new DataView(table.buffer, table.byteOffset, table.byteLength);
  let pos = fcClx;
  const clxEnd = fcClx + lcbClx;
  // Clx 开头可能有若干 Prc（属性修改），跳过后才是 Pcdt。
  while (pos < clxEnd && table[pos] === 0x01) {
    pos += 3 + tableView.getUint16(pos + 1, true);
  }
  if (table[pos] !== 0x02) throw new DocParseError('Corrupted piece table');
  const lcb = tableView.getUint32(pos + 1, true);
  const plc = pos + 5;
  const pieceCount = Math.floor((lcb - 4) / 12);
  if (pieceCount <= 0 || plc + lcb > table.length) throw new DocParseError('Corrupted piece table');

  const latin = new TextDecoder('windows-1252');
  const utf16 = new TextDecoder('utf-16le');
  const limit = ccpText > 0 ? ccpText : Number.MAX_SAFE_INTEGER;
  const parts: string[] = [];
  for (let i = 0; i < pieceCount; i++) {
    const cpStart = tableView.getUint32(plc + i * 4, true);
    if (cpStart >= limit) break;
    const cpEnd = Math.min(tableView.getUint32(plc + (i + 1) * 4, true), limit);
    if (cpEnd <= cpStart) continue;
    const count = cpEnd - cpStart;
    const rawFc = tableView.getUint32(plc + (pieceCount + 1) * 4 + i * 8 + 2, true);
    const compressed = (rawFc & 0x40000000) !== 0;
    const fc = rawFc & 0x3fffffff;
    if (compressed) {
      const start = fc / 2;
      parts.push(
        latin.decode(wordDocument.subarray(start, Math.min(start + count, wordDocument.length))),
      );
    } else {
      parts.push(
        utf16.decode(wordDocument.subarray(fc, Math.min(fc + count * 2, wordDocument.length))),
      );
    }
  }
  return parts.join('');
};

/**
 * 把 Word 控制字符整理成段落：\r 段落、\x07 单元格/行尾、\x0C 分页/分节、
 * \x0B 段内换行。域代码（\x13 指令 \x14 结果 \x15）只保留结果部分。
 */
export const docCharsToParagraphs = (chars: string): string[][] => {
  const paragraphs: string[][] = [];
  let lines: string[] = [];
  let line = '';
  // 每层域：true 表示还在指令部分（不显示）。
  const fields: boolean[] = [];
  const flushParagraph = () => {
    lines.push(line);
    line = '';
    const trimmed = lines.map((l) => l.trim());
    if (trimmed.some(Boolean)) paragraphs.push(trimmed);
    lines = [];
  };
  for (const ch of chars) {
    const code = ch.charCodeAt(0);
    if (code === 0x13) {
      fields.push(true);
      continue;
    }
    if (code === 0x14) {
      if (fields.length) fields[fields.length - 1] = false;
      continue;
    }
    if (code === 0x15) {
      fields.pop();
      continue;
    }
    if (fields.some(Boolean)) continue;
    switch (code) {
      case 0x0d:
      case 0x07:
      case 0x0c:
      case 0x0e:
        flushParagraph();
        break;
      case 0x0b:
        lines.push(line);
        line = '';
        break;
      case 0x09:
        line += '\t';
        break;
      case 0x1e:
        line += '\u2011';
        break;
      default:
        // 其余控制字符是图片、脚注引用等占位符，不是正文。
        if (code >= 0x20) line += ch;
    }
  }
  flushParagraph();
  return paragraphs;
};

const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** .doc → 段落 HTML。 */
export const docToHtml = (bytes: ArrayBuffer | Uint8Array): string => {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const paragraphs = docCharsToParagraphs(readMainDocumentChars(new CompoundFile(data)));
  if (paragraphs.length === 0) throw new DocParseError('Document has no readable text');
  return paragraphs.map((lines) => `<p>${lines.map(escapeHtml).join('<br/>')}</p>`).join('\n');
};
