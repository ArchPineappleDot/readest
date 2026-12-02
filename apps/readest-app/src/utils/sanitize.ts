import DOMPurify from 'dompurify';

/**
 * Strip untrusted HTML (Send-to-Readest email/web/DOCX conversion, OPDS feed
 * descriptions, etc.) down to safe, EPUB-appropriate structural markup. Removes
 * scripts, event handlers, styles, iframes, and form controls; keeps headings,
 * text, lists, tables, links and images.
 *
 * Runs against the real DOM, so callers must be on the client (browser or Tauri
 * webview), both of which provide `window`/`DOMParser`.
 */
// The MathML KaTeX emits for Markdown math (utils/md.ts).
const MATHML_TAGS = [
  'math',
  'semantics',
  'annotation',
  'mrow',
  'mi',
  'mn',
  'mo',
  'mtext',
  'mspace',
  'msup',
  'msub',
  'msubsup',
  'mfrac',
  'msqrt',
  'mroot',
  'mover',
  'munder',
  'munderover',
  'mtable',
  'mtr',
  'mtd',
  'mstyle',
  'mpadded',
  'mphantom',
  'menclose',
  'mglyph',
];
const MATHML_ATTR = [
  'display',
  'encoding',
  'mathvariant',
  'stretchy',
  'fence',
  'separator',
  'lspace',
  'rspace',
  'accent',
  'accentunder',
  'largeop',
  'minsize',
  'maxsize',
  'linethickness',
  'scriptlevel',
  'displaystyle',
  'width',
  'height',
  'depth',
  'voffset',
  'columnalign',
  'columnlines',
  'columnspacing',
  'rowlines',
  'rowspacing',
  'notation',
  'mathcolor',
  'mathbackground',
  'mathsize',
];

// Markdown 作者手写的内联 HTML（Typora 能渲染的那些）：折叠块、按键、
// 居中/字体颜色、音视频等。表格对齐 `align` 和有序列表起始号 `start`
// 也是 marked 自己输出的属性。
const MARKDOWN_TAGS = [
  'mark',
  'kbd',
  'samp',
  'var',
  'details',
  'summary',
  'small',
  'big',
  'abbr',
  'cite',
  'q',
  'dfn',
  'time',
  'div',
  'center',
  'font',
  'strike',
  'tt',
  'ruby',
  'rt',
  'rp',
  'bdi',
  'bdo',
  'wbr',
  'caption',
  'colgroup',
  'col',
  'tfoot',
  'video',
  'audio',
  'source',
];
const MARKDOWN_ATTR = [
  'align',
  'valign',
  'start',
  'reversed',
  'type',
  'style',
  'width',
  'height',
  'color',
  'size',
  'face',
  'open',
  'controls',
  'loop',
  'muted',
  'poster',
  'preload',
  'dir',
  'lang',
  'datetime',
  'span',
];

export function sanitizeHtml(html: string, { mathMl = false, markdown = false } = {}): string {
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [
      ...(mathMl ? MATHML_TAGS : []),
      ...(markdown ? MARKDOWN_TAGS : []),
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'p',
      'br',
      'hr',
      'blockquote',
      'pre',
      'code',
      'strong',
      'em',
      'b',
      'i',
      'u',
      's',
      'del',
      'ins',
      'sup',
      'sub',
      'span',
      'ul',
      'ol',
      'li',
      'dl',
      'dt',
      'dd',
      'table',
      'thead',
      'tbody',
      'tr',
      'th',
      'td',
      'a',
      'img',
      'figure',
      'figcaption',
      // Markdown footnote definitions arrive wrapped in <section class="footnotes">
      // (see utils/mdFootnotes.ts), which must survive to be found and re-emitted.
      'section',
    ],
    // `id` is allowed so heading anchors survive — the EPUB's nested
    // navMap uses `chapter1.xhtml#heading-id` to link the TOC sidebar to
    // each section. Without it readers see one entry per chapter only.
    // `class` is allowed so Markdown code fences keep their `language-*`
    // class for theming (see utils/md.ts).
    ALLOWED_ATTR: [
      'href',
      'src',
      'alt',
      'title',
      'colspan',
      'rowspan',
      'id',
      'class',
      ...(mathMl ? MATHML_ATTR : []),
      ...(markdown ? MARKDOWN_ATTR : []),
    ],
    // Drop anything that would load or run remote code.
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'input'],
    FORBID_ATTR: ['srcset'],
    ALLOW_DATA_ATTR: false,
  });
}

/**
 * Strip scripts and event handlers from an untrusted *document* before it is
 * handed to `DOMParser`. Unlike `sanitizeHtml`, this keeps the document
 * structure (`<head>`, `<title>`, sectioning elements) so title extraction and
 * Readability still work — it only removes anything executable.
 */
export function sanitizeForParsing(html: string): string {
  return DOMPurify.sanitize(html, { WHOLE_DOCUMENT: true });
}
