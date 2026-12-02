/**
 * OLE 复合文档（CFB）的最小读取器：.doc、.xls、.ppt 都装在这种容器里，
 * 这里只做一件事——按名字取出一条流。
 */

const CFB_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ENDOFCHAIN = 0xfffffffe;
const FREESECT = 0xffffffff;
const DIR_ENTRY_SIZE = 128;
const STREAM_TYPE = 2;
const ROOT_TYPE = 5;

export class CfbParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CfbParseError';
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
export class CompoundFile {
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
      throw new CfbParseError('Not an OLE compound document');
    }
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const sectorShift = this.view.getUint16(0x1e, true);
    const miniShift = this.view.getUint16(0x20, true);
    if (sectorShift < 7 || sectorShift > 16 || miniShift > sectorShift) {
      throw new CfbParseError('Corrupted OLE header');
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
      if (++guard > 1_000_000) throw new CfbParseError('Corrupted DIFAT chain');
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
      throw new CfbParseError('Unexpected end of file');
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
        throw new CfbParseError('Corrupted sector chain');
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
      if (!root) throw new CfbParseError('Missing root entry');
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
