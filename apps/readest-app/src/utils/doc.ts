/**
 * Word 97–2003（.doc）正文提取。
 *
 * .doc 是 OLE 复合文档（CFB）：正文字符在 WordDocument 流里，按 Table 流中
 * Clx 的 piece table 分段存放，每段要么是 cp1252 的单字节、要么是 UTF-16LE。
 * 这里只取主文档正文（不含脚注、页眉页脚），段落、换行、表格单元格保留为
 * 段落结构；格式、图片和嵌入对象不处理。
 */

import { CompoundFile } from './cfb';

export { CfbParseError as DocParseError, isCfbFile } from './cfb';
import { CfbParseError as DocParseError } from './cfb';

const WORD_IDENT = 0xa5ec;
// Word 97 起 nFib ≥ 101；更早的 Word 6/95 结构不同。
const MIN_WORD97_NFIB = 101;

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
