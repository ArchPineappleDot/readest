// Typora 风格的 Markdown 只读渲染：扩展语法、代码高亮、提示框、[TOC]、
// emoji、内联 HTML、化学式和图表。Mermaid 需要真实排版，这里用桩替代。
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mermaidMock = vi.hoisted(() => ({
  initialize: vi.fn(),
  parse: vi.fn(async (text: string) => !text.includes('BROKEN')),
  render: vi.fn(async (id: string, text: string) => ({
    svg: `<svg xmlns="http://www.w3.org/2000/svg" id="${id}" viewBox="0 0 320.5 100"><text>${text.length}</text><br></svg>`,
  })),
}));
vi.mock('mermaid', () => ({ default: mermaidMock }));

import type { BookDoc } from '@/libs/document';
import { makeMarkdownBook, renderMarkdownXhtml } from '@/utils/md';
import { flowchartJsToMermaid, jsSequenceToMermaid } from '@/utils/mdDiagrams';

type MdBook = BookDoc & { toc: NonNullable<BookDoc['toc']> };

const render = async (content: string) => {
  const book = (await makeMarkdownBook(
    new File([content], 'note.md', { type: 'text/markdown' }),
  )) as unknown as MdBook;
  const doc = await book.sections[0]!.createDocument();
  expect(doc.querySelector('parsererror')).toBeNull();
  return doc;
};

beforeEach(() => {
  mermaidMock.parse.mockClear();
  mermaidMock.render.mockClear();
});

describe('Typora inline syntax', () => {
  it('renders highlight, superscript, subscript and keeps strikethrough', async () => {
    const doc = await render('==重点== x^2^ H~2~O ~~删掉~~ a\\ ^b\\ c^');

    expect(doc.querySelector('mark')?.textContent).toBe('重点');
    expect(doc.querySelector('sup')?.textContent).toBe('2');
    expect(doc.querySelector('sub')?.textContent).toBe('2');
    expect(doc.querySelector('del')?.textContent).toBe('删掉');
    expect(doc.querySelectorAll('sup')[1]?.textContent).toBe('b c');
  });

  it('leaves look-alike plain text alone', async () => {
    const doc = await render(
      'a == b == c, 2^10 and 3^4, ~ about ~ 5, cost $5 and $10, x[^1]\n\n[^1]: n',
    );

    expect(doc.querySelector('mark')).toBeNull();
    expect(doc.querySelector('sub')).toBeNull();
    expect(doc.querySelector('del')).toBeNull();
    expect(doc.querySelectorAll('sup')).toHaveLength(1);
    expect(doc.querySelector('[role="doc-noteref"]')).not.toBeNull();
    expect(doc.body.textContent).toContain('2^10 and 3^4');
  });

  it('draws task list boxes instead of dropped form controls', async () => {
    const doc = await render('- [ ] todo\n- [x] done\n');

    expect(doc.querySelector('input')).toBeNull();
    expect(doc.querySelectorAll('.md-task')).toHaveLength(2);
    expect(doc.querySelectorAll('.md-task-done')).toHaveLength(1);
  });

  it('keeps table alignment and ordered list start numbers', async () => {
    const doc = await render('| a | b |\n|:-:|--:|\n| 1 | 2 |\n\n3. three\n4. four\n');

    expect(doc.querySelector('th')?.getAttribute('align')).toBe('center');
    expect(doc.querySelectorAll('td')[1]?.getAttribute('align')).toBe('right');
    expect(doc.querySelector('ol')?.getAttribute('start')).toBe('3');
  });
});

describe('code, alerts, TOC and links', () => {
  it('highlights fenced code by its language', async () => {
    const doc = await render(
      '```python\ndef f():\n    return 1\n```\n\n```dockerfile\nFROM alpine\n```\n\n```nolang\nplain <b>\n```\n\n`def` inline',
    );
    const blocks = doc.querySelectorAll('pre > code');

    expect(blocks[0]?.classList.contains('hljs')).toBe(true);
    expect(blocks[0]?.querySelector('.hljs-keyword')?.textContent).toBe('def');
    expect(blocks[1]?.querySelector('.hljs-keyword')).not.toBeNull();
    expect(blocks[2]?.classList.contains('hljs')).toBe(false);
    expect(blocks[2]?.textContent).toBe('plain <b>\n');
    expect(doc.querySelector('p > code')?.children).toHaveLength(0);
  });

  it('turns [!TYPE] blockquotes into alerts', async () => {
    const doc = await render('> [!WARNING]\n> 小心 **烫**\n\n> 普通引用\n');
    const alert = doc.querySelector('blockquote.md-alert-warning');

    expect(alert?.querySelector('.md-alert-title')?.textContent).toBe('Warning');
    expect(alert?.textContent).not.toContain('[!WARNING]');
    expect(alert?.querySelector('strong')?.textContent).toBe('烫');
    expect(doc.querySelectorAll('blockquote.md-alert')).toHaveLength(1);
  });

  it('fills [TOC] with nested links and resolves heading-text links', async () => {
    const doc = await render(
      '[TOC]\n\n## 第一节\n\n### 小节 A\n\n## 第二节：结尾\n\n[去结尾](#第二节：结尾) [同上](#%E7%AC%AC%E4%BA%8C%E8%8A%82%E7%BB%93%E5%B0%BE)\n',
    );
    const toc = doc.querySelector('nav.md-toc');
    const links = Array.from(toc?.querySelectorAll('a') ?? []);

    expect(links.map((a) => a.textContent)).toEqual(['第一节', '小节 A', '第二节：结尾']);
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['#第一节', '#小节-a', '#第二节结尾']);
    expect(toc?.querySelector('li > ul > li > a')?.textContent).toBe('小节 A');
    expect(doc.getElementById('第二节结尾')?.tagName).toBe('h2');
    const bodyLinks = Array.from(doc.querySelectorAll('p > a')).map((a) => a.getAttribute('href'));
    expect(bodyLinks).toEqual(['#第二节结尾', '#第二节结尾']);
  });

  it('replaces emoji shortcodes outside code', async () => {
    const doc = await render(':smile: :+1: :not_an_emoji: `:smile:`');

    expect(doc.body.textContent).toContain('😄 👍 :not_an_emoji:');
    expect(doc.querySelector('code')?.textContent).toBe(':smile:');
  });
});

describe('inline HTML and math', () => {
  it('keeps Typora inline HTML but still strips active content', async () => {
    const doc = await render(
      '<details><summary>更多</summary>内容</details>\n\n' +
        '按 <kbd>Ctrl</kbd>，<span style="color:red">红字</span>\n\n' +
        '<div align="center">居中</div>\n\n' +
        '<script>alert(1)</script><iframe src="https://x"></iframe><input type="checkbox">' +
        '<img src="a.png" width="50%" onerror="alert(1)">\n',
    );

    expect(doc.querySelector('details > summary')?.textContent).toBe('更多');
    expect(doc.querySelector('kbd')?.textContent).toBe('Ctrl');
    expect(doc.querySelector('span[style]')?.getAttribute('style')).toBe('color:red');
    expect(doc.querySelector('div')?.getAttribute('align')).toBe('center');
    expect(doc.querySelector('script, iframe, input')).toBeNull();
    expect(doc.querySelector('img')?.getAttribute('width')).toBe('50%');
    expect(doc.querySelector('img')?.hasAttribute('onerror')).toBe(false);
  });

  it('renders mhchem formulas', async () => {
    const doc = await render('水是 $\\ce{H2O}$。');

    expect(doc.querySelector('math msub')).not.toBeNull();
    expect(doc.querySelector('.katex-error, merror')).toBeNull();
    expect(doc.querySelector('annotation')?.textContent).toBe('\\ce{H2O}');
  });
});

describe('diagrams', () => {
  it('renders mermaid, flow and sequence blocks as SVG images', async () => {
    const doc = await render(
      '```mermaid\ngraph TD\nA-->B\n```\n\n```flow\nst=>start: 开始\ne=>end: 结束\nst->e\n```\n\n```sequence\nAlice->Bob: Hi\n```\n',
    );
    const images = Array.from(doc.querySelectorAll('figure.md-diagram > img'));

    expect(images).toHaveLength(3);
    const src = images[0]!.getAttribute('src')!;
    expect(src.startsWith('data:image/svg+xml;base64,')).toBe(true);
    const svg = new TextDecoder().decode(
      Uint8Array.from(atob(src.split(',')[1]!), (c) => c.charCodeAt(0)),
    );
    expect(
      new DOMParser().parseFromString(svg, 'image/svg+xml').querySelector('parsererror'),
    ).toBeNull();
    expect(images[0]!.getAttribute('width')).toBe('321');
    const sources = mermaidMock.render.mock.calls.map(([, text]) => text);
    expect(sources[1]).toContain('flowchart TD');
    expect(sources[2]).toContain('sequenceDiagram');
    expect(doc.querySelector('pre')).toBeNull();
  });

  it('keeps the code block when a diagram does not parse', async () => {
    const doc = await render('```mermaid\nBROKEN\n```\n');

    expect(doc.querySelector('figure')).toBeNull();
    expect(doc.querySelector('pre > code')?.textContent).toBe('BROKEN\n');
  });

  it('applies the same rendering to Markdown chapters inside an EPUB', async () => {
    const xhtml = await renderMarkdownXhtml(
      '# 标题\n\n==亮== :tada:\n\n```mermaid\ngraph TD\nA-->B\n```\n',
    );
    const doc = new DOMParser().parseFromString(xhtml, 'application/xhtml+xml');

    expect(doc.querySelector('parsererror')).toBeNull();
    expect(doc.getElementById('标题')).not.toBeNull();
    expect(doc.querySelector('mark')?.textContent).toBe('亮');
    expect(doc.body.textContent).toContain('🎉');
    expect(doc.querySelector('figure.md-diagram img')).not.toBeNull();
    expect(doc.querySelector('style')?.textContent).toContain('.md-alert-note');
  });
});

describe('Typora legacy diagram syntax', () => {
  it('converts flowchart.js to a Mermaid flowchart', () => {
    const mermaid = flowchartJsToMermaid(
      [
        'st=>start: Start|past:>http://example.com[blank]',
        'e=>end: End',
        'op1=>operation: My "Operation"',
        'cond=>condition: Yes or No?',
        'io=>inputoutput: catch #1',
        'sub1=>subroutine: Sub',
        '',
        'st->op1(right)->cond',
        'cond(yes, right)->io->e',
        'cond(no)->sub1(left)->op1',
        'io->missing',
      ].join('\n'),
    );

    expect(mermaid.split('\n')[0]).toBe('flowchart TD');
    expect(mermaid).toContain('n_st(["Start"])');
    expect(mermaid).toContain('n_e(["End"])');
    expect(mermaid).toContain('n_op1["My #quot;Operation#quot;"]');
    expect(mermaid).toContain('n_cond{"Yes or No?"}');
    expect(mermaid).toContain('n_io[/"catch #35;1"/]');
    expect(mermaid).toContain('n_sub1[["Sub"]]');
    expect(mermaid).toContain('n_cond -->|"yes"| n_io');
    expect(mermaid).toContain('n_cond -->|"no"| n_sub1');
    expect(mermaid).toContain('n_st --> n_op1');
    expect(mermaid).toContain('n_missing["missing"]');
    expect(mermaid).not.toMatch(/right|left/);
  });

  it('converts js-sequence-diagrams to a Mermaid sequence diagram', () => {
    const mermaid = jsSequenceToMermaid(
      [
        'Title: 握手',
        'participant "Web Server" as S',
        'Alice Smith->S: GET /',
        'S-->Alice Smith: 200; ok',
        'S->>end: async',
        'end-->>S: done',
        'Note right of S: 处理中',
        'Note over Alice Smith,S: 结束',
      ].join('\n'),
    );

    expect(mermaid.startsWith('---\ntitle: "握手"\n---\nsequenceDiagram')).toBe(true);
    expect(mermaid).toContain('participant p0 as Web Server');
    expect(mermaid).toContain('participant p1 as Alice Smith');
    expect(mermaid).toContain('participant p2 as end');
    expect(mermaid).toContain('p1->>p0: GET /');
    expect(mermaid).toContain('p0-->>p1: 200#59; ok');
    expect(mermaid).toContain('p0-)p2: async');
    expect(mermaid).toContain('p2--)p0: done');
    expect(mermaid).toContain('Note right of p0: 处理中');
    expect(mermaid).toContain('Note over p1,p0: 结束');
  });
});
