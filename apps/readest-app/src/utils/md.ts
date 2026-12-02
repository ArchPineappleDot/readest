import katex from 'katex';
// 化学式 \ce{…} / \pu{…}（Typora 内置 mhchem）
import 'katex/contrib/mhchem';
import { Marked, type TokenizerAndRendererExtension } from 'marked';
import markedFootnote from 'marked-footnote';
import markedKatex from 'marked-katex-extension';

import type { BookDoc, BookMetadata } from '@/libs/document';
import { buildHtmlBook, wrapXhtml } from './htmlBook';
import { MARKDOWN_STYLE, enhanceMarkdownBody, typoraExtension } from './mdExtras';
import {
  FOOTNOTE_PREFIX_ID,
  buildChapterFootnotes,
  expandInlineFootnotes,
  extractFootnoteDefs,
  normalizeFootnoteDefinitionIndent,
} from './mdFootnotes';
import { frontmatterToMetadata, parseFrontmatter } from './mdFrontmatter';
import { sanitizeHtml } from './sanitize';

// Render a standalone Markdown (.md) file into an in-memory foliate-js book at
// runtime (no EPUB conversion); see utils/htmlBook.ts for the book contract.

// A scoped parser: `marked` itself is a shared singleton also imported by the
// annotation note renderer and the export dialog, and must not gain footnote
// parsing as a side effect.
// Math renders as MathML, since no KaTeX stylesheet is loaded in the book.
const KATEX_OPTIONS = { throwOnError: false, output: 'mathml' } as const;

// Inline math takes Pandoc's rule for `$…$`: a non-space right inside each `$`
// and no digit right after the closing one, so prices like `$5 and $10` stay
// text. No space is needed before the opening `$`, so CJK text like
// `（记为 $N_T$）` renders (issue #6870). `$$…$$` is display math anywhere.
const INLINE_MATH =
  /^\$\$(?!\$)((?:\\.|[^\\\n])*?(?:\\.|[^\\\n$]))\$\$|^\$(?![\s$])((?:\\.|[^\\\n$])*?(?:\\.|[^\\\s$]))\$(?!\d)/;

const inlineMath: TokenizerAndRendererExtension = {
  name: 'inlineMath',
  level: 'inline',
  // Only where math opens: a `$` run that opens none (`$$$x$$$`) is skipped
  // whole, or its `$$x$$` tail would be retried one `$` later.
  start: (src) => {
    for (let index = src.indexOf('$'); index >= 0; ) {
      const rest = src.slice(index);
      if (INLINE_MATH.test(rest)) return index;
      index = src.indexOf('$', index + (/^\$+/.exec(rest)?.[0].length ?? 1));
    }
    return undefined;
  },
  tokenizer: (src) => {
    const match = INLINE_MATH.exec(src);
    if (!match) return undefined;
    const displayMode = match[1] !== undefined;
    const text = (displayMode ? match[1] : match[2]) ?? '';
    return { type: 'inlineMath', raw: match[0], text: text.trim(), displayMode };
  },
  renderer: (token) =>
    katex.renderToString(token['text'] as string, {
      ...KATEX_OPTIONS,
      displayMode: token['displayMode'] as boolean,
    }),
};

// The extension's block rule (`$$` on lines of their own) is kept; its inline
// rule is replaced by the one above.
const blockMath = markedKatex(KATEX_OPTIONS).extensions?.filter(
  (extension) => extension.name === 'blockKatex',
);

const markdown = new Marked({ gfm: true }).use(
  markedFootnote({ prefixId: FOOTNOTE_PREFIX_ID }),
  { extensions: [...(blockMath ?? []), inlineMath] },
  {
    hooks: { preprocess: (src) => expandInlineFootnotes(normalizeFootnoteDefinitionIndent(src)) },
  },
  typoraExtension,
);

// Markdown 正文 → 经过过滤和 Typora 风格后处理的 <body>
async function renderMarkdownBody(source: string): Promise<HTMLElement> {
  const rawHtml = await markdown.parse(source);
  const safeHtml = sanitizeHtml(rawHtml, { mathMl: true, markdown: true });
  const docBody = new DOMParser().parseFromString(safeHtml, 'text/html').body;
  await enhanceMarkdownBody(docBody);
  return docBody;
}

/**
 * 把 EPUB 包里的一个 Markdown 章节渲染成完整的 XHTML 文档。
 *
 * 与 makeMarkdownBook 不同，这里整章就是一个 spine 条目，不按 <h1> 拆分；
 * 书名、目录和阅读顺序都以 OPF 为准，所以 frontmatter 只剥离、不使用。
 * 相对路径（图片、章节之间的链接）原样保留，由 foliate-js 按 EPUB 内的位置解析。
 */
export async function renderMarkdownXhtml(text: string): Promise<string> {
  const { body } = parseFrontmatter(text);
  // 标题已带 id，目录（nav.xhtml）可以用 chapter.md#标题 指向某个标题
  const docBody = await renderMarkdownBody(body);

  const footnoteDefs = extractFootnoteDefs(docBody);
  const usedIds = new Set<string>();
  for (const el of Array.from(docBody.querySelectorAll('[id]'))) {
    if (el.id) usedIds.add(el.id);
  }
  const uniqueId = (base: string): string => {
    let id = base;
    let n = 1;
    while (usedIds.has(id)) id = `${base}-${n++}`;
    usedIds.add(id);
    return id;
  };

  const nodes = Array.from(docBody.childNodes);
  const notes = buildChapterFootnotes(nodes, 0, footnoteDefs, uniqueId);
  if (notes) nodes.push(notes);

  const serializer = new XMLSerializer();
  const inner = nodes.map((node) => serializer.serializeToString(node)).join('');
  return wrapXhtml(inner, 'ltr', MARKDOWN_STYLE);
}

export async function makeMarkdownBook(file: File): Promise<BookDoc> {
  const text = await file.text();
  // The frontmatter block is stripped before rendering so it does not show up
  // as a stray `<hr>` + text; its keys become the book's metadata (issue #5279).
  const { body, fields } = parseFrontmatter(text);
  const { metadata: frontmatter, coverBlob } = frontmatterToMetadata(fields);
  const docBody = await renderMarkdownBody(body);

  // The filename is the title unless frontmatter — an explicit metadata block —
  // says otherwise. A heading is body content: preferring the first <h1> made
  // every note whose first line is a heading import under that heading instead
  // of its own name, and the <h1> was matched by tag name rather than position,
  // so one buried mid-document could win even when the file opened with an <h2>.
  const title = frontmatter.title || file.name.replace(/\.(?:md|markdown)$/i, '');

  return buildHtmlBook(
    docBody.innerHTML,
    {
      author: '',
      language: '',
      ...frontmatter,
      title,
      // A frontmatter identifier — an explicit one, else the ISBN — makes the
      // same book import to the same `metaHash` from any copy of the file. With
      // neither, the filename stays the identifier, so books already in the
      // library keep the hash they were imported under.
      identifier: frontmatter.identifier || frontmatter.isbn || file.name,
      // Frontmatter may list several authors; the import formats the array.
    } as BookMetadata,
    coverBlob,
    'ltr',
    MARKDOWN_STYLE,
  );
}
