/**
 * PowerPoint 演示文稿（.pptx / .ppt）转成可翻页阅读的章节。
 *
 * 每张幻灯片变成一章：标题、正文（项目符号按层级保留）、表格、图片和演讲者备注，
 * 按幻灯片原有的先后顺序排列。动画、母版背景、图表、SmartArt、形状绘图不处理。
 *
 * - pptx：zip + XML，用 fflate 解包、DOMParser 解析，能带上图片。
 * - ppt ：OLE 容器里的二进制记录流（PowerPoint 97–2003），只提取文字。
 */

import { strFromU8, unzipSync } from 'fflate';
import { CfbParseError, CompoundFile } from './cfb';
import {
  attr,
  childrenByName,
  elementsByName,
  escapeHtml,
  firstChild,
  isChineseText,
  type OfficeBook,
  type OfficeChapter,
  type OfficeImage,
  OfficeParseError,
  parseXml,
  textToHtml,
} from './officeBook';
import { SPREADSHEET_CSS } from './spreadsheet';

export const PRESENTATION_CSS = `${SPREADSHEET_CSS}
figure.slide-picture { margin: 0.8em 0; text-align: center; }
figure.slide-picture img { max-width: 100%; height: auto; }
.slide-notes-title { margin-top: 1.5em; font-weight: bold; opacity: 0.75; }
.slide-notes { opacity: 0.85; }
`;

/** 一段文字：层级、项目符号、内容。 */
interface Paragraph {
  text: string;
  level: number;
  bullet: 'bullet' | 'number' | null;
}

const renderParagraphs = (paragraphs: Paragraph[]): string => {
  let html = '';
  const open: ('ul' | 'ol')[] = [];
  const closeTo = (depth: number) => {
    while (open.length > depth) html += `</li></${open.pop()}>`;
  };
  for (const para of paragraphs) {
    if (!para.text.trim()) continue;
    const content = textToHtml(para.text);
    if (!para.bullet) {
      closeTo(0);
      html += `<p>${content}</p>\n`;
      continue;
    }
    const depth = Math.min(para.level, 8) + 1;
    if (open.length > depth) {
      closeTo(depth);
      html += '</li>\n<li>';
    } else if (open.length === depth) {
      html += '</li>\n<li>';
    } else {
      while (open.length < depth) {
        const tag = para.bullet === 'number' && open.length === depth - 1 ? 'ol' : 'ul';
        open.push(tag);
        html += `<${tag}>\n<li>`;
      }
    }
    html += content;
  }
  closeTo(0);
  return html;
};

const slideLabel = (index: number, chinese: boolean): string =>
  chinese ? `幻灯片 ${index}` : `Slide ${index}`;

const slideChapter = (
  index: number,
  title: string,
  body: string,
  notes: string,
  chinese: boolean,
): OfficeChapter => {
  const heading = title ? `${index}. ${title}` : slideLabel(index, chinese);
  const notesHtml = notes
    ? `<hr/>\n<p class="slide-notes-title">${chinese ? '备注' : 'Notes'}</p>\n<div class="slide-notes">${notes}</div>`
    : '';
  return { title: heading, html: `<h1>${escapeHtml(heading)}</h1>\n${body}${notesHtml}` };
};

/* ------------------------------------------------------------------ */
/* pptx                                                                */
/* ------------------------------------------------------------------ */

const PPTX_XML =
  /^ppt\/(presentation\.xml|_rels\/presentation\.xml\.rels|slides\/[^/]+\.xml|slides\/_rels\/[^/]+\.rels|notesSlides\/[^/]+\.xml)$/;

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  bmp: 'image/bmp',
};
/** 单张图片和全部图片的体积上限，避免把几百兆的素材塞进电子书。 */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 60 * 1024 * 1024;

const IGNORED_PLACEHOLDERS = new Set(['sldNum', 'dt', 'ftr', 'hdr']);
const TITLE_PLACEHOLDERS = new Set(['title', 'ctrTitle']);

const joinZipPath = (baseDir: string, target: string): string => {
  if (target.startsWith('/')) return target.slice(1);
  const out: string[] = [];
  for (const part of `${baseDir}/${target}`.split('/')) {
    if (part === '..') out.pop();
    else if (part && part !== '.') out.push(part);
  }
  return out.join('/');
};

interface Relationship {
  type: string;
  target: string;
}

const readRelationships = (xml: string | undefined, baseDir: string): Map<string, Relationship> => {
  const map = new Map<string, Relationship>();
  if (!xml) return map;
  for (const rel of elementsByName(parseXml(xml, 'rels'), 'Relationship')) {
    const id = rel.getAttribute('Id');
    const target = rel.getAttribute('Target');
    if (!id || !target) continue;
    const external = rel.getAttribute('TargetMode') === 'External';
    map.set(id, {
      type: rel.getAttribute('Type') ?? '',
      target: external ? target : joinZipPath(baseDir, target),
    });
  }
  return map;
};

/** `a:p` → 段落。 */
const readDrawingParagraph = (p: Element, bulletByDefault: boolean): Paragraph => {
  let text = '';
  for (const child of Array.from(p.children)) {
    if (child.localName === 'r' || child.localName === 'fld') {
      text += firstChild(child, 't')?.textContent ?? '';
    } else if (child.localName === 'br') {
      text += '\n';
    }
  }
  const props = firstChild(p, 'pPr');
  let bullet: Paragraph['bullet'] = bulletByDefault ? 'bullet' : null;
  if (props) {
    if (firstChild(props, 'buNone')) bullet = null;
    else if (firstChild(props, 'buAutoNum')) bullet = 'number';
    else if (firstChild(props, 'buChar') || firstChild(props, 'buBlip')) bullet = 'bullet';
  }
  return { text, level: Number(props?.getAttribute('lvl') ?? 0) || 0, bullet };
};

const readTextBody = (body: Element | undefined, bulletByDefault: boolean): Paragraph[] =>
  body ? childrenByName(body, 'p').map((p) => readDrawingParagraph(p, bulletByDefault)) : [];

const placeholderOf = (shape: Element): { type: string | null; exists: boolean } => {
  const ph = elementsByName(shape, 'ph')[0];
  return { type: ph?.getAttribute('type') ?? null, exists: !!ph };
};

interface PptxContext {
  rels: Map<string, Relationship>;
  /** 本章引用的图片：zip 路径 → 在 EPUB 里的相对路径。 */
  media: Map<string, string>;
}

const renderTable = (frame: Element): string => {
  const table = elementsByName(frame, 'tbl')[0];
  if (!table) return '';
  const firstRow = ['1', 'true'].includes(
    elementsByName(table, 'tblPr')[0]?.getAttribute('firstRow') ?? '',
  );
  const rows = childrenByName(table, 'tr').map((tr, rowIndex) => {
    const cells = childrenByName(tr, 'tc')
      .filter(
        (tc) =>
          !['1', 'true'].includes(tc.getAttribute('hMerge') ?? '') &&
          !['1', 'true'].includes(tc.getAttribute('vMerge') ?? ''),
      )
      .map((tc) => {
        const tag = firstRow && rowIndex === 0 ? 'th' : 'td';
        const text = readTextBody(firstChild(tc, 'txBody'), false)
          .map((para) => para.text)
          .filter((line) => line.trim())
          .join('\n');
        let spans = '';
        const colSpan = Number(tc.getAttribute('gridSpan') ?? 1);
        const rowSpan = Number(tc.getAttribute('rowSpan') ?? 1);
        if (colSpan > 1) spans += ` colspan="${colSpan}"`;
        if (rowSpan > 1) spans += ` rowspan="${rowSpan}"`;
        return `<${tag}${spans}>${textToHtml(text)}</${tag}>`;
      })
      .join('');
    return `<tr>${cells}</tr>`;
  });
  return rows.length ? `<table class="sheet"><tbody>\n${rows.join('\n')}\n</tbody></table>\n` : '';
};

interface SlideContent {
  title: string;
  html: string;
}

const readSlideShapes = (root: Element, ctx: PptxContext): SlideContent => {
  let title = '';
  let html = '';

  const walk = (parent: Element) => {
    for (const child of Array.from(parent.children)) {
      switch (child.localName) {
        case 'sp': {
          const ph = placeholderOf(child);
          if (ph.type && IGNORED_PLACEHOLDERS.has(ph.type)) break;
          const isTitle = !!ph.type && TITLE_PLACEHOLDERS.has(ph.type);
          // 正文占位符默认带项目符号；副标题和普通文本框只在明确设置时才有
          const bulletByDefault =
            ph.exists && (ph.type === null || ph.type === 'body' || ph.type === 'obj');
          const paragraphs = readTextBody(firstChild(child, 'txBody'), bulletByDefault);
          if (isTitle) {
            if (!title) {
              title = paragraphs
                .map((para) => para.text.replace(/\s+/g, ' ').trim())
                .filter(Boolean)
                .join(' ');
            }
            break;
          }
          html += renderParagraphs(paragraphs);
          break;
        }
        case 'graphicFrame':
          html += renderTable(child);
          break;
        case 'pic': {
          const blip = elementsByName(child, 'blip')[0];
          const rel = ctx.rels.get(blip ? (attr(blip, 'embed') ?? '') : '');
          const ext = rel?.target.split('.').pop()?.toLowerCase() ?? '';
          if (!rel || !IMAGE_MIME[ext]) break;
          const alt = elementsByName(child, 'cNvPr')[0]?.getAttribute('descr') ?? '';
          const path = `images/${rel.target.split('/').pop()}`;
          ctx.media.set(rel.target, path);
          html += `<figure class="slide-picture"><img src="${escapeHtml(path)}" alt="${escapeHtml(alt)}"/></figure>\n`;
          break;
        }
        case 'grpSp':
          walk(child);
          break;
        case 'AlternateContent': {
          const branch = firstChild(child, 'Choice') ?? firstChild(child, 'Fallback');
          if (branch) walk(branch);
          break;
        }
        default:
      }
    }
  };

  const tree = elementsByName(root, 'spTree')[0];
  if (tree) walk(tree);
  return { title, html };
};

const readNotes = (xml: string | undefined): string => {
  if (!xml) return '';
  const doc = parseXml(xml, 'notesSlide');
  const lines: string[] = [];
  for (const shape of elementsByName(doc, 'sp')) {
    const ph = placeholderOf(shape);
    if (ph.type !== 'body') continue;
    for (const para of readTextBody(firstChild(shape, 'txBody'), false)) {
      if (para.text.trim()) lines.push(`<p>${textToHtml(para.text)}</p>`);
    }
  }
  return lines.join('\n');
};

export const pptxToBook = (bytes: Uint8Array): OfficeBook => {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, { filter: (file) => PPTX_XML.test(file.name) });
  } catch (err) {
    throw new OfficeParseError(`Not a valid pptx archive: ${String(err)}`);
  }
  const read = (name: string): string | undefined => {
    const data = files[name];
    return data ? strFromU8(data) : undefined;
  };

  // 幻灯片顺序以 presentation.xml 里的 sldIdLst 为准，不是文件名
  const presentationXml = read('ppt/presentation.xml');
  if (!presentationXml) throw new OfficeParseError('Missing ppt/presentation.xml');
  const presentationRels = readRelationships(read('ppt/_rels/presentation.xml.rels'), 'ppt');
  let slidePaths = elementsByName(parseXml(presentationXml, 'presentation.xml'), 'sldId')
    .map((el) => presentationRels.get(attr(el, 'id') ?? '')?.target)
    .filter((path): path is string => !!path && !!files[path]);
  if (slidePaths.length === 0) {
    slidePaths = Object.keys(files)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)![1]) - Number(/(\d+)\.xml$/.exec(b)![1]));
  }
  if (slidePaths.length === 0) throw new OfficeParseError('Presentation has no slides');

  const slides = slidePaths.map((path) => {
    const dir = path.slice(0, path.lastIndexOf('/'));
    const name = path.slice(path.lastIndexOf('/') + 1);
    const rels = readRelationships(read(`${dir}/_rels/${name}.rels`), dir);
    const ctx: PptxContext = { rels, media: new Map() };
    const content = readSlideShapes(parseXml(read(path)!, path).documentElement, ctx);
    const notesRel = Array.from(rels.values()).find((rel) => rel.type.endsWith('/notesSlide'));
    const notes = notesRel ? readNotes(read(notesRel.target)) : '';
    return { ...content, notes, media: ctx.media };
  });

  const sample = slides
    .map((s) => `${s.title}${s.html}${s.notes}`)
    .join('')
    .replace(/<[^>]+>/g, '');
  const chinese = isChineseText(sample);

  // 只解出被引用到的图片
  const wanted = new Set(slides.flatMap((s) => Array.from(s.media.keys())));
  const images: OfficeImage[] = [];
  const included = new Set<string>();
  if (wanted.size > 0) {
    let media: Record<string, Uint8Array> = {};
    try {
      media = unzipSync(bytes, { filter: (file) => wanted.has(file.name) });
    } catch {
      // 图片坏了不影响文字
    }
    let total = 0;
    for (const [zipPath, data] of Object.entries(media)) {
      if (data.length > MAX_IMAGE_BYTES || total + data.length > MAX_TOTAL_IMAGE_BYTES) continue;
      total += data.length;
      const ext = zipPath.split('.').pop()!.toLowerCase();
      images.push({
        path: `images/${zipPath.split('/').pop()}`,
        bytes: data,
        mime: IMAGE_MIME[ext]!,
      });
      included.add(`images/${zipPath.split('/').pop()}`);
    }
  }

  const chapters: OfficeChapter[] = [];
  slides.forEach((slide, i) => {
    // 图片没能带进来时，把对应的 <img> 去掉，避免书里出现破图
    const html = slide.html.replace(
      /<figure class="slide-picture"><img src="([^"]*)"[^>]*\/><\/figure>\n/g,
      (m, src: string) => (included.has(src.replace(/&amp;/g, '&')) ? m : ''),
    );
    if (!slide.title && !html.trim() && !slide.notes) return;
    chapters.push(slideChapter(i + 1, slide.title, html, slide.notes, chinese));
  });
  if (chapters.length === 0) throw new OfficeParseError('Presentation has no readable content');
  return { chapters, images, css: PRESENTATION_CSS };
};

/* ------------------------------------------------------------------ */
/* ppt                                                                 */
/* ------------------------------------------------------------------ */

const PPT = {
  SLIDE_CONTAINER: 0x03ee,
  SLIDE_PERSIST_ATOM: 0x03f3,
  SLIDE_LIST_WITH_TEXT: 0x0ff0,
  TEXT_HEADER_ATOM: 0x0f9f,
  TEXT_CHARS_ATOM: 0x0fa0,
  TEXT_BYTES_ATOM: 0x0fa8,
  OUTLINE_TEXT_REF_ATOM: 0x0f9e,
  CLIENT_TEXTBOX: 0xf00d,
} as const;

/** TextHeaderAtom 的文字类型（MS-PPT 2.13.33）。 */
const PPT_TITLE_TYPES = new Set([0, 6]);
const PPT_BULLET_TYPES = new Set([1, 7, 8]);

interface PptRecord {
  version: number;
  instance: number;
  type: number;
  /** 记录内容的起止位置（不含 8 字节头）。 */
  start: number;
  end: number;
}

const readPptRecord = (view: DataView, pos: number, limit: number): PptRecord | null => {
  if (pos + 8 > limit) return null;
  const verInst = view.getUint16(pos, true);
  const length = view.getUint32(pos + 4, true);
  const start = pos + 8;
  return {
    version: verInst & 0x0f,
    instance: verInst >> 4,
    type: view.getUint16(pos + 2, true),
    start,
    end: Math.min(start + length, limit),
  };
};

interface PptText {
  kind: number;
  text: string;
}

const decodePptText = (stream: Uint8Array, rec: PptRecord): string => {
  const data = stream.subarray(rec.start, rec.end);
  if (rec.type === PPT.TEXT_CHARS_ATOM) {
    return new TextDecoder('utf-16le').decode(data.subarray(0, data.length - (data.length % 2)));
  }
  let out = '';
  for (const byte of data) out += String.fromCharCode(byte);
  return out;
};

/** 收集一段记录里依次出现的文字块（TextHeaderAtom 说明类型，后面跟文字原子）。 */
const collectTexts = (
  stream: Uint8Array,
  view: DataView,
  start: number,
  end: number,
): PptText[] => {
  const texts: PptText[] = [];
  let kind = 4;
  for (let pos = start; ; ) {
    const rec = readPptRecord(view, pos, end);
    if (!rec) break;
    if (rec.type === PPT.TEXT_HEADER_ATOM && rec.end - rec.start >= 4) {
      kind = view.getUint32(rec.start, true);
    } else if (rec.type === PPT.TEXT_CHARS_ATOM || rec.type === PPT.TEXT_BYTES_ATOM) {
      texts.push({ kind, text: decodePptText(stream, rec) });
    }
    pos = rec.end;
  }
  return texts;
};

interface PptSlide {
  /** 大纲里的文字（标题、正文占位符）。 */
  outline: PptText[];
  /** 幻灯片自己绘图里的文本框。 */
  boxes: PptText[];
}

const PPT_DOCUMENT_CONTAINER = 0x03e8;
const PPT_USER_EDIT_ATOM = 0x0ff5;
const PPT_PERSIST_DIRECTORY_ATOM = 0x1772;
const PPT_CURRENT_USER_ATOM = 0x0ff6;

/** 幻灯片自己绘图里的文本框；带 OutlineTextRefAtom 的文字在大纲里，这里不重复收集。 */
const collectSlideBoxes = (
  stream: Uint8Array,
  view: DataView,
  start: number,
  end: number,
): PptText[] => {
  const boxes: PptText[] = [];
  const walk = (from: number, to: number) => {
    for (let pos = from; ; ) {
      const rec = readPptRecord(view, pos, to);
      if (!rec) break;
      pos = rec.end;
      if (rec.version !== 0xf) continue;
      if (rec.type === PPT.CLIENT_TEXTBOX) {
        let referencesOutline = false;
        for (let p = rec.start; ; ) {
          const child = readPptRecord(view, p, rec.end);
          if (!child) break;
          if (child.type === PPT.OUTLINE_TEXT_REF_ATOM) referencesOutline = true;
          p = child.end;
        }
        if (!referencesOutline) boxes.push(...collectTexts(stream, view, rec.start, rec.end));
      } else {
        walk(rec.start, rec.end);
      }
    }
  };
  walk(start, end);
  return boxes;
};

interface PptSlideEntry {
  persistId: number;
  texts: PptText[];
}

/** SlideListWithText（幻灯片那一组）：每个 SlidePersistAtom 开始一张新幻灯片。 */
const readSlideList = (stream: Uint8Array, view: DataView, rec: PptRecord): PptSlideEntry[] => {
  const entries: PptSlideEntry[] = [];
  let current: PptSlideEntry | null = null;
  let kind = 4;
  for (let p = rec.start; ; ) {
    const child = readPptRecord(view, p, rec.end);
    if (!child) break;
    p = child.end;
    if (child.type === PPT.SLIDE_PERSIST_ATOM) {
      current = {
        persistId: child.end - child.start >= 4 ? view.getUint32(child.start, true) : -1,
        texts: [],
      };
      entries.push(current);
      kind = 4;
    } else if (child.type === PPT.TEXT_HEADER_ATOM && child.end - child.start >= 4) {
      kind = view.getUint32(child.start, true);
    } else if (
      current &&
      (child.type === PPT.TEXT_CHARS_ATOM || child.type === PPT.TEXT_BYTES_ATOM)
    ) {
      current.texts.push({ kind, text: decodePptText(stream, child) });
    }
  }
  return entries;
};

/**
 * 沿 Current User → UserEditAtom 链 → PersistDirectory 找到“最新一次保存”的文档和每张
 * 幻灯片的位置。PowerPoint 增量保存会把旧版本留在文件里，直接按顺序扫描会读到重复的幻灯片。
 */
const readSlidesByPersistDirectory = (
  stream: Uint8Array,
  currentUser: Uint8Array | null,
): PptSlide[] | null => {
  if (!currentUser || currentUser.length < 20) return null;
  const view = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
  const user = new DataView(currentUser.buffer, currentUser.byteOffset, currentUser.byteLength);
  if (user.getUint16(2, true) !== PPT_CURRENT_USER_ATOM) return null;

  const persist = new Map<number, number>();
  let docPersistId = -1;
  const seen = new Set<number>();
  for (
    let offset = user.getUint32(16, true);
    offset > 0 && !seen.has(offset) && seen.size < 1000;
  ) {
    seen.add(offset);
    const edit = readPptRecord(view, offset, stream.length);
    if (!edit || edit.type !== PPT_USER_EDIT_ATOM || edit.end - edit.start < 20) return null;
    const lastEdit = view.getUint32(edit.start + 8, true);
    const directoryOffset = view.getUint32(edit.start + 12, true);
    if (docPersistId < 0) docPersistId = view.getUint32(edit.start + 16, true);

    const directory = readPptRecord(view, directoryOffset, stream.length);
    if (directory?.type === PPT_PERSIST_DIRECTORY_ATOM) {
      for (let p = directory.start; p + 4 <= directory.end; ) {
        const info = view.getUint32(p, true);
        p += 4;
        const first = info & 0xfffff;
        const count = info >>> 20;
        for (let i = 0; i < count && p + 4 <= directory.end; i++, p += 4) {
          // 新的编辑先处理，已经有的 id 不被旧版本覆盖
          if (!persist.has(first + i)) persist.set(first + i, view.getUint32(p, true));
        }
      }
    }
    offset = lastEdit;
  }

  const docOffset = persist.get(docPersistId);
  if (docOffset === undefined) return null;
  const doc = readPptRecord(view, docOffset, stream.length);
  if (!doc || doc.type !== PPT_DOCUMENT_CONTAINER || doc.version !== 0xf) return null;

  let entries: PptSlideEntry[] | null = null;
  for (let p = doc.start; ; ) {
    const child = readPptRecord(view, p, doc.end);
    if (!child) break;
    p = child.end;
    if (child.type === PPT.SLIDE_LIST_WITH_TEXT && child.version === 0xf && child.instance === 0) {
      entries = readSlideList(stream, view, child);
      break;
    }
  }
  if (!entries || entries.length === 0) return null;

  return entries.map((entry) => {
    const offset = persist.get(entry.persistId);
    const container = offset === undefined ? null : readPptRecord(view, offset, stream.length);
    const boxes =
      container?.type === PPT.SLIDE_CONTAINER && container.version === 0xf
        ? collectSlideBoxes(stream, view, container.start, container.end)
        : [];
    return { outline: entry.texts, boxes };
  });
};

/** 没有 Current User 流或链断了时的兜底：按文件里出现的顺序扫描。 */
const readSlidesByScanning = (stream: Uint8Array): PptSlide[] => {
  const view = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
  const outlines: PptText[][] = [];
  const containers: PptText[][] = [];

  const walk = (start: number, end: number) => {
    for (let pos = start; ; ) {
      const rec = readPptRecord(view, pos, end);
      if (!rec) break;
      pos = rec.end;
      if (rec.version !== 0xf) continue;
      if (rec.type === PPT.SLIDE_LIST_WITH_TEXT) {
        if (rec.instance === 0)
          outlines.push(...readSlideList(stream, view, rec).map((e) => e.texts));
      } else if (rec.type === PPT.SLIDE_CONTAINER) {
        containers.push(collectSlideBoxes(stream, view, rec.start, rec.end));
      } else {
        walk(rec.start, rec.end);
      }
    }
  };
  walk(0, stream.length);

  const count = Math.max(outlines.length, containers.length);
  const slides: PptSlide[] = [];
  for (let i = 0; i < count; i++) {
    slides.push({
      outline: outlines[i] ?? [],
      // 两边数量对不上时，不敢把绘图里的文本框按顺序配给幻灯片
      boxes:
        outlines.length === containers.length || outlines.length === 0 ? (containers[i] ?? []) : [],
    });
  }
  return slides;
};

const readPptSlides = (stream: Uint8Array, currentUser: Uint8Array | null): PptSlide[] => {
  try {
    const slides = readSlidesByPersistDirectory(stream, currentUser);
    if (slides) return slides;
  } catch {
    // 目录链损坏，退回到顺序扫描
  }
  return readSlidesByScanning(stream);
};

const pptParagraphs = (text: string, bullet: boolean): Paragraph[] =>
  text
    .split(/\r|\n/)
    .map((line) => line.replace(/\u000b/g, '\n').replace(/\u0000/g, ''))
    .filter((line) => line.trim())
    .map((line) => ({ text: line, level: 0, bullet: bullet ? ('bullet' as const) : null }));

export const pptToBook = (bytes: Uint8Array): OfficeBook => {
  let stream: Uint8Array | null;
  let currentUser: Uint8Array | null = null;
  try {
    const file = new CompoundFile(bytes);
    stream = file.stream('PowerPoint Document');
    currentUser = file.stream('Current User');
  } catch (err) {
    if (err instanceof CfbParseError) throw new OfficeParseError(err.message);
    throw err;
  }
  if (!stream) throw new OfficeParseError('Missing PowerPoint Document stream');

  const slides = readPptSlides(stream, currentUser);
  const sample = slides
    .flatMap((slide) => [...slide.outline, ...slide.boxes])
    .map((t) => t.text)
    .join('');
  const chinese = isChineseText(sample);

  const chapters: OfficeChapter[] = [];
  slides.forEach((slide, i) => {
    let title = '';
    let html = '';
    for (const { kind, text } of [...slide.outline, ...slide.boxes]) {
      if (PPT_TITLE_TYPES.has(kind)) {
        if (!title)
          title = text
            .replace(/[\r\n\u000b]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        continue;
      }
      html += renderParagraphs(pptParagraphs(text, PPT_BULLET_TYPES.has(kind)));
    }
    if (!title && !html.trim()) return;
    chapters.push(slideChapter(i + 1, title, html, '', chinese));
  });
  if (chapters.length === 0) throw new OfficeParseError('Presentation has no readable text');
  return { chapters, images: [], css: PRESENTATION_CSS };
};
