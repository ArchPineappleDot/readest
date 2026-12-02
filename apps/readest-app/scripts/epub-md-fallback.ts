// 给 EPUB 里的 Markdown 章节补上 XHTML 版本，供不认识 .md 的阅读器使用。
// Readest 直接渲染 .md；其他阅读器沿 manifest 的 fallback 读取生成的 .xhtml。
// 生成的 XHTML 与 Readest 里显示的一致（同一个 renderMarkdownXhtml）。
//
// 用法（macOS / Linux / Windows 通用，在 apps/readest-app 下运行）：
//   pnpm exec tsx scripts/epub-md-fallback.ts <input.epub> [output.epub]
// 默认输出为 <input>.compat.epub，不覆盖已有文件。
import { access, readFile, writeFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import {
  BlobReader,
  TextReader,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
  ZipWriter,
  configure,
  type Entry,
} from '@zip.js/zip.js';

const MARKDOWN_TYPES = ['text/markdown', 'text/x-markdown'];
const DOCUMENT_TYPES = ['application/xhtml+xml', 'text/html', 'image/svg+xml'];
const OPF_NS = 'http://www.idpf.org/2007/opf';

type ManifestItem = {
  id: string;
  href: string;
  path: string;
  mediaType: string;
  fallback: string | null;
};

type Conversion = {
  item: ManifestItem;
  xhtmlId: string;
  xhtmlPath: string;
  properties: string[];
};

const usage = 'Usage: pnpm exec tsx scripts/epub-md-fallback.ts <input.epub> [output.epub]';

const inputArg = process.argv[2];
if (!inputArg) throw new Error(usage);
const inputPath = resolve(inputArg);
const outputPath = resolve(
  process.argv[3] ?? `${inputPath.slice(0, -extname(inputPath).length)}.compat.epub`,
);
if (inputPath === outputPath) throw new Error('Input and output paths must differ');
if (await exists(outputPath))
  throw new Error(`Refusing to overwrite existing output: ${outputPath}`);

// DOMPurify 在模块加载时读取 window，必须先装好 DOM 再导入渲染器。
// 用 jsdom 而不是 happy-dom：后者序列化 XHTML 时会输出大写标签。
const domWindow = new JSDOM('<!DOCTYPE html>').window;
Object.assign(globalThis, {
  window: domWindow,
  document: domWindow.document,
  DOMParser: domWindow.DOMParser,
  XMLSerializer: domWindow.XMLSerializer,
  Node: domWindow.Node,
});
const { renderMarkdownXhtml } = await import('../src/utils/md');

configure({ useWebWorkers: false });

// EPUB 的文件名必须是 UTF-8；macOS 的 zip 命令不设 UTF-8 标志，否则会被当成 CP437
const reader = new ZipReader(new BlobReader(new Blob([await readFile(inputPath)])), {
  filenameEncoding: 'utf-8',
});
const entries = (await reader.getEntries()).filter((entry) => !entry.directory);
const entryByName = new Map(entries.map((entry) => [entry.filename, entry]));

const readText = async (name: string) => {
  const entry = entryByName.get(name);
  if (!entry) throw new Error(`Missing file in EPUB: ${name}`);
  return new TextDecoder().decode(await readBytes(entry));
};

const containerDoc = parseXml(await readText('META-INF/container.xml'));
const opfPath = containerDoc.querySelector('rootfile')?.getAttribute('full-path');
if (!opfPath) throw new Error('container.xml has no rootfile');
const opfText = await readText(opfPath);
const opfDoc = parseXml(opfText);

const items: ManifestItem[] = Array.from(opfDoc.getElementsByTagNameNS(OPF_NS, 'item')).map(
  (el) => {
    const href = el.getAttribute('href') ?? '';
    return {
      id: el.getAttribute('id') ?? '',
      href,
      path: resolvePath(opfPath, href),
      mediaType: el.getAttribute('media-type') ?? '',
      fallback: el.getAttribute('fallback'),
    };
  },
);
const usedIds = new Set(items.map((item) => item.id));
const usedPaths = new Set(entries.map((entry) => entry.filename));

const conversions: Conversion[] = [];
for (const item of items) {
  if (!isMarkdownItem(item)) continue;
  if (item.fallback) {
    console.log(`跳过 ${item.path}：已有 fallback="${item.fallback}"`);
    continue;
  }
  if (!entryByName.has(item.path)) throw new Error(`Manifest item not found in EPUB: ${item.path}`);
  const xhtmlId = uniqueName(`${item.id}-xhtml`, usedIds);
  const xhtmlPath = uniqueName(item.path.replace(/\.(?:md|markdown)$/i, '') + '.xhtml', usedPaths);
  conversions.push({ item, xhtmlId, xhtmlPath, properties: [] });
}

if (!conversions.length) {
  await reader.close();
  console.log('没有需要补 XHTML 的 Markdown 章节，未生成输出文件。');
  process.exit(0);
}

const generated = new Map<string, string>();
for (const conversion of conversions) {
  const rendered = await renderMarkdownXhtml(await readText(conversion.item.path));
  const { xhtml, properties } = finalizeXhtml(rendered, conversion.item.path);
  conversion.properties = properties;
  generated.set(conversion.xhtmlPath, xhtml);
}

const writer = new ZipWriter(new Uint8ArrayWriter(), { extendedTimestamp: false });
// OCF 要求 mimetype 是第一个条目且不压缩
await writer.add('mimetype', new TextReader('application/epub+zip'), { level: 0 });
for (const entry of entries) {
  if (entry.filename === 'mimetype') continue;
  if (entry.filename === opfPath) {
    await writer.add(opfPath, new TextReader(patchOpf(opfText, conversions, opfPath)));
  } else {
    await writer.add(entry.filename, new Uint8ArrayReader(await readBytes(entry)));
  }
}
for (const [path, xhtml] of generated) await writer.add(path, new TextReader(xhtml));
await reader.close();
await writeFile(outputPath, await writer.close());

for (const { item, xhtmlPath } of conversions) console.log(`${item.path} -> ${xhtmlPath}`);
console.log(`已生成 ${outputPath}`);

async function exists(path: string) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readBytes(entry: Entry) {
  if (entry.directory) throw new Error(`Not a file: ${entry.filename}`);
  return entry.getData(new Uint8ArrayWriter());
}

function parseXml(text: string) {
  return new DOMParser().parseFromString(text, 'application/xml');
}

function isMarkdownItem(item: ManifestItem) {
  if (MARKDOWN_TYPES.includes(item.mediaType)) return true;
  if (DOCUMENT_TYPES.includes(item.mediaType)) return false;
  return /\.(?:md|markdown)$/i.test(item.path);
}

// 把 href 按 base 文件所在目录解析成 zip 内路径
function resolvePath(base: string, href: string) {
  const url = new URL(href, `epub:/${base}`);
  return decodeURIComponent(url.pathname.slice(1));
}

function relativePath(from: string, to: string) {
  const fromDirs = from.split('/').slice(0, -1);
  const toParts = to.split('/');
  let common = 0;
  while (common < fromDirs.length && fromDirs[common] === toParts[common]) common++;
  const parts = [...fromDirs.slice(common).map(() => '..'), ...toParts.slice(common)];
  return parts.map(encodeURIComponent).join('/');
}

function uniqueName(name: string, used: Set<string>) {
  const dot = name.lastIndexOf('.');
  const hasExt = dot > name.lastIndexOf('/') && dot > 0 && name.endsWith('.xhtml');
  const stem = hasExt ? name.slice(0, dot) : name;
  const ext = hasExt ? name.slice(dot) : '';
  let candidate = name;
  for (let n = 1; used.has(candidate); n++) candidate = `${stem}-${n}${ext}`;
  used.add(candidate);
  return candidate;
}

// 补上 EPUB 要求的 <title>，去掉指向不存在 id 的 aria-describedby，
// 并给出 OPF 需要声明的 properties。章节之间指向 .md 的链接保持不变：
// 规范要求链接指向 spine 项，阅读器自己沿 fallback 找到 .xhtml。
function finalizeXhtml(rendered: string, markdownPath: string) {
  const doc = parseXml(rendered);
  const head = doc.getElementsByTagName('head')[0];
  if (head && !head.getElementsByTagName('title').length) {
    const heading = doc.querySelector('h1, h2, h3, h4, h5, h6');
    const title = doc.createElementNS(doc.documentElement.namespaceURI, 'title');
    title.textContent = heading?.textContent?.trim() || markdownPath.split('/').pop()!;
    head.insertBefore(title, head.firstChild);
  }
  for (const el of Array.from(doc.querySelectorAll('[aria-describedby]'))) {
    const ids = el.getAttribute('aria-describedby')!.split(/\s+/).filter(Boolean);
    const kept = ids.filter((id) => doc.getElementById(id));
    if (kept.length) el.setAttribute('aria-describedby', kept.join(' '));
    else el.removeAttribute('aria-describedby');
  }
  const properties: string[] = [];
  if (doc.getElementsByTagNameNS('http://www.w3.org/1998/Math/MathML', 'math').length) {
    properties.push('mathml');
  }
  if (doc.getElementsByTagNameNS('http://www.w3.org/2000/svg', 'svg').length) {
    properties.push('svg');
  }
  const xhtml = `<?xml version="1.0" encoding="utf-8"?>\n${new XMLSerializer().serializeToString(doc)}`;
  return { xhtml, properties };
}

// 文本方式修改 OPF，保留作者原有的格式和注释
function patchOpf(text: string, list: Conversion[], opf: string) {
  const byId = new Map(list.map((c) => [c.item.id, c]));
  let patched = text.replace(/<((?:[\w-]+:)?item)\b([^>]*?)(\/?)>/g, (tag, name, attrs, slash) => {
    const id = /\sid\s*=\s*(["'])(.*?)\1/.exec(attrs)?.[2];
    const conversion = id ? byId.get(id) : undefined;
    if (!conversion) return tag;
    return `<${name}${attrs.replace(/\s*$/, '')} fallback="${conversion.xhtmlId}"${slash ? ' /' : ''}>`;
  });
  const manifestClose = /<\/((?:[\w-]+:)?manifest)\s*>/.exec(patched);
  if (!manifestClose) throw new Error('OPF has no closing manifest tag');
  const prefix = manifestClose[1]!.includes(':') ? manifestClose[1]!.split(':')[0] + ':' : '';
  const newItems = list
    .map((c) => {
      const properties = c.properties.length ? ` properties="${c.properties.join(' ')}"` : '';
      const href = relativePath(opf, c.xhtmlPath);
      return `  <${prefix}item id="${c.xhtmlId}" href="${href}" media-type="application/xhtml+xml"${properties}/>\n  `;
    })
    .join('');
  patched = patched.slice(0, manifestClose.index) + newItems + patched.slice(manifestClose.index);
  return patched;
}
