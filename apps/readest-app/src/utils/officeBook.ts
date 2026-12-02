/**
 * Excel / PowerPoint 转 EPUB 时共用的类型和小工具。
 */

/** 一章正文：HTML 片段，还没有经过净化。 */
export interface OfficeChapter {
  title: string;
  html: string;
}

/** 内嵌图片：`path` 相对于 OEBPS/，要和正文里 `<img src>` 一致。 */
export interface OfficeImage {
  path: string;
  bytes: Uint8Array;
  mime: string;
}

export interface OfficeBook {
  chapters: OfficeChapter[];
  images: OfficeImage[];
  /** 追加到 EPUB 样式表的 CSS（表格、幻灯片版式）。 */
  css: string;
}

export class OfficeParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OfficeParseError';
  }
}

export const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** 文本里的换行变成 `<br/>`，其余转义。 */
export const textToHtml = (text: string): string => escapeHtml(text).replace(/\r?\n/g, '<br/>');

/** 内容里含有汉字时，章节标题用中文；否则用英文。 */
export const isChineseText = (text: string): boolean => /[\u3400-\u9fff]/.test(text);

/** 把字节按给定编码解码；浏览器不认识的编码退回 windows-1252。 */
export const decodeBytes = (bytes: Uint8Array, encoding: string): string => {
  try {
    return new TextDecoder(encoding).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
};

/** 用 DOMParser 解析 XML；解析失败时抛出带文件名的错误。 */
export const parseXml = (text: string, name: string): Document => {
  // 去掉 BOM，否则 DOMParser 会报“XML 声明前有内容”
  const doc = new DOMParser().parseFromString(text.replace(/^\uFEFF/, ''), 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) {
    throw new OfficeParseError(`Malformed XML in ${name}`);
  }
  return doc;
};

/** 按本地名（忽略命名空间前缀）取所有后代元素。 */
export const elementsByName = (root: Document | Element, name: string): Element[] =>
  Array.from(root.getElementsByTagNameNS('*', name));

/** 按本地名取直接子元素。 */
export const childrenByName = (parent: Element, name: string): Element[] =>
  Array.from(parent.children).filter((child) => child.localName === name);

export const firstChild = (parent: Element, name: string): Element | undefined =>
  Array.from(parent.children).find((child) => child.localName === name);

/** 取属性值，命名空间前缀不同（r:id / relationships:id）时也能取到。 */
export const attr = (el: Element, name: string): string | null => {
  const direct = el.getAttribute(name);
  if (direct !== null) return direct;
  for (const a of Array.from(el.attributes)) {
    if (a.localName === name) return a.value;
  }
  return null;
};
