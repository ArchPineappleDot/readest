// Typora 风格的 Markdown 扩展（只读渲染）：
// - 行内语法：==高亮==、^上标^、~下标~，任务列表复选框
// - 渲染后处理：标题锚点、按标题文字跳转的链接、[TOC] 目录、
//   GitHub/Typora 提示框（> [!NOTE]）、代码高亮、图表、:emoji: 短代码
// 后处理在 sanitizeHtml 之后执行，生成的标签和属性都由这里控制。
import hljs from 'highlight.js/lib/common';
import apache from 'highlight.js/lib/languages/apache';
import armasm from 'highlight.js/lib/languages/armasm';
import awk from 'highlight.js/lib/languages/awk';
import clojure from 'highlight.js/lib/languages/clojure';
import cmake from 'highlight.js/lib/languages/cmake';
import dart from 'highlight.js/lib/languages/dart';
import delphi from 'highlight.js/lib/languages/delphi';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import elixir from 'highlight.js/lib/languages/elixir';
import erlang from 'highlight.js/lib/languages/erlang';
import fortran from 'highlight.js/lib/languages/fortran';
import fsharp from 'highlight.js/lib/languages/fsharp';
import gradle from 'highlight.js/lib/languages/gradle';
import groovy from 'highlight.js/lib/languages/groovy';
import haskell from 'highlight.js/lib/languages/haskell';
import http from 'highlight.js/lib/languages/http';
import julia from 'highlight.js/lib/languages/julia';
import latex from 'highlight.js/lib/languages/latex';
import matlab from 'highlight.js/lib/languages/matlab';
import nginx from 'highlight.js/lib/languages/nginx';
import nix from 'highlight.js/lib/languages/nix';
import ocaml from 'highlight.js/lib/languages/ocaml';
import powershell from 'highlight.js/lib/languages/powershell';
import properties from 'highlight.js/lib/languages/properties';
import protobuf from 'highlight.js/lib/languages/protobuf';
import scala from 'highlight.js/lib/languages/scala';
import tcl from 'highlight.js/lib/languages/tcl';
import verilog from 'highlight.js/lib/languages/verilog';
import vhdl from 'highlight.js/lib/languages/vhdl';
import vim from 'highlight.js/lib/languages/vim';
import x86asm from 'highlight.js/lib/languages/x86asm';
import type { MarkedExtension, TokenizerAndRendererExtension, Tokens } from 'marked';

import { isDiagramLanguage, renderDiagram } from './mdDiagrams';

// highlight.js/lib/common 之外、Typora 代码块里常见的语言
const EXTRA_LANGUAGES = {
  apache,
  armasm,
  awk,
  clojure,
  cmake,
  dart,
  delphi,
  dockerfile,
  elixir,
  erlang,
  fortran,
  fsharp,
  gradle,
  groovy,
  haskell,
  http,
  julia,
  latex,
  matlab,
  nginx,
  nix,
  ocaml,
  powershell,
  properties,
  protobuf,
  scala,
  tcl,
  verilog,
  vhdl,
  vim,
  x86asm,
};
for (const [name, language] of Object.entries(EXTRA_LANGUAGES)) {
  if (!hljs.getLanguage(name)) hljs.registerLanguage(name, language);
}

// 只在真正能匹配的位置截断普通文本，避免孤立的 `^`、`~`、`==` 打断别的行内语法
const startAt =
  (marker: string, pattern: RegExp) =>
  (src: string): number | undefined => {
    for (let index = src.indexOf(marker); index >= 0; index = src.indexOf(marker, index + 1)) {
      if (pattern.test(src.slice(index))) return index;
    }
    return undefined;
  };

const inlineWrapper = (
  name: string,
  tag: string,
  marker: string,
  pattern: RegExp,
): TokenizerAndRendererExtension => ({
  name,
  level: 'inline',
  start: startAt(marker, pattern),
  tokenizer(src) {
    const match = pattern.exec(src);
    if (!match) return undefined;
    // `\ ` 是 Typora 在上下标里写空格的方式
    const inner = match[1]!.replace(/\\ /g, ' ');
    return { type: name, raw: match[0], tokens: this.lexer.inlineTokens(inner) };
  },
  renderer(token) {
    return `<${tag}>${this.parser.parseInline(token.tokens ?? [])}</${tag}>`;
  },
});

// ==高亮==：内容两端不能是空白，避免把 `a == b == c` 这样的文字当成高亮
const HIGHLIGHT = /^==(?![\s=])((?:\\.|[^\n\\])*?[^\s\\])==/;
// ^上标^ / ~下标~：Pandoc/Typora 规则，内容不含未转义的空白；
// `~~删除线~~` 的开头是两个 `~`，不会被下标吃掉
const SUPERSCRIPT = /^\^((?:\\.|[^\s^\\])+)\^/;
const SUBSCRIPT = /^~((?:\\.|[^\s~\\])+)~(?!~)/;

export const typoraExtension: MarkedExtension = {
  extensions: [
    inlineWrapper('mdHighlight', 'mark', '==', HIGHLIGHT),
    inlineWrapper('mdSuperscript', 'sup', '^', SUPERSCRIPT),
    inlineWrapper('mdSubscript', 'sub', '~', SUBSCRIPT),
  ],
  renderer: {
    // <input> 会被 sanitizeHtml 当成表单控件去掉，改用纯样式的方框
    checkbox({ checked }: Tokens.Checkbox) {
      return `<span class="md-task${checked ? ' md-task-done' : ''}"></span>`;
    },
  },
};

/** 标题锚点：保留中日韩等各种文字，规则与 Typora / GitHub 相同 */
export const markdownSlug = (text: string): string =>
  text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-') || 'section';

const ALERT_TITLES: Record<string, string> = {
  note: 'Note',
  tip: 'Tip',
  important: 'Important',
  warning: 'Warning',
  caution: 'Caution',
};

const isFootnoteHeading = (el: Element) => !!el.closest('section.footnotes');

function assignHeadingIds(body: HTMLElement): Element[] {
  const usedIds = new Set(
    Array.from(body.querySelectorAll('[id]'))
      .map((el) => el.id)
      .filter(Boolean),
  );
  const headings = Array.from(body.querySelectorAll('h1, h2, h3, h4, h5, h6')).filter(
    (el) => !isFootnoteHeading(el),
  );
  for (const heading of headings) {
    if (heading.id) continue;
    const base = markdownSlug(heading.textContent ?? '');
    let id = base;
    for (let n = 1; usedIds.has(id); n++) id = `${base}-${n}`;
    usedIds.add(id);
    heading.id = id;
  }
  return headings;
}

// Typora 允许 [链接](#标题文字)，标题文字里可以有空格和标点。
// 阅读器按原样比对 #后面的 id，所以统一改写成未编码的真实 id。
function resolveHeadingLinks(body: HTMLElement) {
  const ids = new Set(
    Array.from(body.querySelectorAll('[id]'))
      .map((el) => el.id)
      .filter(Boolean),
  );
  for (const link of Array.from(body.querySelectorAll('a[href^="#"]'))) {
    const raw = link.getAttribute('href')!.slice(1);
    if (ids.has(raw)) continue;
    let fragment = raw;
    try {
      fragment = decodeURIComponent(raw);
    } catch {
      // 保留无法解码的原文
    }
    const target = ids.has(fragment) ? fragment : markdownSlug(fragment);
    if (ids.has(target)) link.setAttribute('href', `#${target}`);
  }
}

function buildToc(body: HTMLElement, headings: Element[]) {
  const placeholders = Array.from(body.querySelectorAll('p')).filter((p) =>
    /^\[toc\]$/i.test(p.textContent?.trim() ?? ''),
  );
  if (!placeholders.length) return;
  const doc = body.ownerDocument;

  const build = () => {
    const nav = doc.createElement('nav');
    nav.className = 'md-toc';
    const root = doc.createElement('ul');
    nav.appendChild(root);
    const stack: { level: number; list: HTMLElement }[] = [{ level: 0, list: root }];
    for (const heading of headings) {
      const label = heading.textContent?.trim();
      if (!label) continue;
      const level = Number(heading.tagName.slice(1));
      while (stack.length > 1 && stack[stack.length - 1]!.level >= level) stack.pop();
      const parent = stack[stack.length - 1]!.list;
      const item = doc.createElement('li');
      const link = doc.createElement('a');
      link.setAttribute('href', `#${heading.id}`);
      link.textContent = label;
      item.appendChild(link);
      parent.appendChild(item);
      const sublist = doc.createElement('ul');
      item.appendChild(sublist);
      stack.push({ level, list: sublist });
    }
    for (const list of Array.from(nav.querySelectorAll('ul'))) {
      if (!list.children.length) list.remove();
    }
    return nav;
  };

  for (const placeholder of placeholders) placeholder.replaceWith(build());
}

function convertAlerts(body: HTMLElement) {
  const doc = body.ownerDocument;
  for (const quote of Array.from(body.querySelectorAll('blockquote'))) {
    const first = quote.firstElementChild;
    if (!first || first.tagName !== 'P') continue;
    const textNode = first.firstChild;
    if (!textNode || textNode.nodeType !== Node.TEXT_NODE) continue;
    const match = /^\s*\[!(note|tip|important|warning|caution)\][ \t]*\n?/i.exec(
      textNode.textContent ?? '',
    );
    if (!match) continue;
    const type = match[1]!.toLowerCase();
    textNode.textContent = (textNode.textContent ?? '').slice(match[0].length);
    if (first.firstChild?.nodeName === 'BR') first.firstChild.remove();
    if (!first.textContent?.trim() && !first.querySelector('img')) first.remove();
    quote.classList.add('md-alert', `md-alert-${type}`);
    const title = doc.createElement('p');
    title.className = 'md-alert-title';
    title.textContent = ALERT_TITLES[type]!;
    quote.insertBefore(title, quote.firstChild);
  }
}

const codeLanguage = (code: Element): string =>
  /(?:^|\s)language-(\S+)/.exec(code.className)?.[1]?.toLowerCase() ?? '';

function highlightCode(body: HTMLElement) {
  for (const code of Array.from(body.querySelectorAll('pre > code'))) {
    const lang = codeLanguage(code);
    if (!lang || !hljs.getLanguage(lang)) continue;
    const { value } = hljs.highlight(code.textContent ?? '', {
      language: lang,
      ignoreIllegals: true,
    });
    // highlight.js 的输出已转义，只含 <span class="hljs-…">
    code.innerHTML = value;
    code.classList.add('hljs');
  }
}

async function renderDiagrams(body: HTMLElement) {
  const doc = body.ownerDocument;
  for (const code of Array.from(body.querySelectorAll('pre > code'))) {
    const lang = codeLanguage(code);
    if (!isDiagramLanguage(lang)) continue;
    const diagram = await renderDiagram(lang, code.textContent ?? '');
    if (!diagram) continue;
    const figure = doc.createElement('figure');
    figure.className = 'md-diagram';
    const img = doc.createElement('img');
    img.setAttribute('src', diagram.src);
    img.setAttribute('alt', `${lang} diagram`);
    if (diagram.width) img.setAttribute('width', String(diagram.width));
    figure.appendChild(img);
    code.parentElement!.replaceWith(figure);
  }
}

const EMOJI_SHORTCODE = /:([a-z0-9_+-]+):/g;
const NO_EMOJI = 'code, pre, kbd, samp, math, svg';

async function replaceEmoji(body: HTMLElement) {
  if (!/:[a-z0-9_+-]+:/.test(body.textContent ?? '')) return;
  const { nameToEmoji } = await import('gemoji');
  const walker = body.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.parentElement?.closest(NO_EMOJI)) textNodes.push(node as Text);
  }
  for (const node of textNodes) {
    const text = node.data;
    const replaced = text.replace(EMOJI_SHORTCODE, (whole, name: string) =>
      Object.hasOwn(nameToEmoji, name) ? nameToEmoji[name]! : whole,
    );
    if (replaced !== text) node.data = replaced;
  }
}

/**
 * 在已经过 sanitizeHtml 的 Markdown 正文上应用 Typora 风格的渲染。
 * 返回正文里的标题元素（已带 id），供调用方生成目录等。
 */
export async function enhanceMarkdownBody(body: HTMLElement): Promise<Element[]> {
  convertAlerts(body);
  await renderDiagrams(body);
  highlightCode(body);
  await replaceEmoji(body);
  const headings = assignHeadingIds(body);
  resolveHeadingLinks(body);
  buildToc(body, headings);
  return headings;
}

// 颜色同时给出浅色值和 light-dark()：阅读器会在书页根元素上设置 color-scheme，
// 不支持 light-dark() 的旧 WebView 忽略第二条声明，退回浅色配色。
const themed = (property: string, light: string, dark: string) =>
  `${property}:${light};${property}:light-dark(${light},${dark})`;

const HLJS_COLORS: [string, string, string][] = [
  [
    '.hljs-doctag,.hljs-keyword,.hljs-meta .hljs-keyword,.hljs-template-tag,.hljs-template-variable,.hljs-type,.hljs-variable.language_',
    '#d73a49',
    '#ff7b72',
  ],
  [
    '.hljs-title,.hljs-title.class_,.hljs-title.class_.inherited__,.hljs-title.function_',
    '#6f42c1',
    '#d2a8ff',
  ],
  [
    '.hljs-attr,.hljs-attribute,.hljs-literal,.hljs-meta,.hljs-number,.hljs-operator,.hljs-selector-attr,.hljs-selector-class,.hljs-selector-id,.hljs-variable,.hljs-section',
    '#005cc5',
    '#79c0ff',
  ],
  ['.hljs-meta .hljs-string,.hljs-regexp,.hljs-string', '#032f62', '#a5d6ff'],
  ['.hljs-built_in,.hljs-symbol', '#e36209', '#ffa657'],
  ['.hljs-code,.hljs-comment,.hljs-formula', '#6a737d', '#8b949e'],
  [
    '.hljs-name,.hljs-quote,.hljs-selector-pseudo,.hljs-selector-tag,.hljs-addition',
    '#22863a',
    '#7ee787',
  ],
  ['.hljs-bullet', '#735c0f', '#f2cc60'],
  ['.hljs-deletion', '#b31d28', '#ffdcd7'],
];

const ALERT_COLORS: [string, string, string][] = [
  ['note', '#0969da', '#4493f8'],
  ['tip', '#1a7f37', '#3fb950'],
  ['important', '#8250df', '#ab7df8'],
  ['warning', '#9a6700', '#d29922'],
  ['caution', '#cf222e', '#f85149'],
];

export const MARKDOWN_STYLE = `
pre { padding: 0.6em 0.8em; border-radius: 4px; background-color: rgba(127, 127, 127, 0.1); }
:not(pre) > code { padding: 0.1em 0.3em; border-radius: 3px; background-color: rgba(127, 127, 127, 0.15); }
.hljs-section, .hljs-strong { font-weight: 700; }
.hljs-emphasis { font-style: italic; }
${HLJS_COLORS.map(([selector, light, dark]) => `${selector} { ${themed('color', light, dark)}; }`).join('\n')}
mark { color: inherit; ${themed('background-color', '#fff3a0', '#6b5a00')}; }
kbd { font-family: monospace; font-size: 0.9em; padding: 0.05em 0.35em; border: 1px solid currentColor; border-radius: 3px; }
th[align="center"], td[align="center"] { text-align: center; }
th[align="right"], td[align="right"] { text-align: right; }
li:has(> .md-task), li:has(> p:first-child > .md-task) { list-style: none; }
.md-task { display: inline-block; position: relative; box-sizing: border-box; width: 0.9em; height: 0.9em; margin-inline-end: 0.45em; vertical-align: -0.1em; border: 1.5px solid currentColor; border-radius: 2px; }
.md-task-done::after { content: ''; position: absolute; left: 0.22em; top: 0.02em; width: 0.22em; height: 0.45em; border: solid currentColor; border-width: 0 0.12em 0.12em 0; transform: rotate(45deg); }
blockquote.md-alert { margin-inline: 0; padding: 0.1em 1em; border-inline-start: 0.25em solid; }
.md-alert-title { font-weight: 600; }
${ALERT_COLORS.map(
  ([type, light, dark]) =>
    `blockquote.md-alert-${type} { ${themed('border-inline-start-color', light, dark)}; }\n` +
    `.md-alert-${type} > .md-alert-title { ${themed('color', light, dark)}; }`,
).join('\n')}
.md-diagram { margin-inline: 0; text-align: center; }
.md-diagram img { padding: 0.5em; box-sizing: border-box; border-radius: 4px; background-color: #fff; }
.md-toc ul { list-style: none; padding-inline-start: 1.2em; }
.md-toc > ul { padding-inline-start: 0; }
.md-toc a { text-decoration: none; }
summary { cursor: pointer; }
`;
