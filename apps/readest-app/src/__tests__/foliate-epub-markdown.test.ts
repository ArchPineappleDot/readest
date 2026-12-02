// EPUB 包里的 Markdown 章节：Readest 注入渲染器后按 XHTML 显示；
// 没有渲染器时沿 manifest 的 fallback 显示作者提供的 XHTML 版本。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EPUB, setMarkdownRenderer } from 'foliate-js/epub.js';
import { renderMarkdownXhtml } from '@/utils/md';

const CONTAINER = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

const OPF = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="BookID" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Markdown Chapters</dc:title>
    <dc:language>zh</dc:language>
    <dc:identifier id="BookID">urn:uuid:markdown-chapters</dc:identifier>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="text/ch1.md" media-type="text/markdown" fallback="ch1-xhtml"/>
    <item id="ch1-xhtml" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="text/ch2.markdown" media-type="application/octet-stream"/>
    <item id="pic" href="images/pic.png" media-type="image/png"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`;

const NAV = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <body><nav epub:type="toc"><ol>
    <li><a href="text/ch1.md">第一章</a></li>
    <li><a href="text/ch2.markdown">第二章</a></li>
  </ol></nav></body>
</html>`;

const CH1_MD = `---
title: 不应显示
---
# Chapter One

Hello **world**.[^1]

![pic](../images/pic.png)

[^1]: A note.
`;

const CH1_XHTML = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <body><h1>Chapter One</h1><p>Fallback XHTML for other readers.</p></body>
</html>`;

const CH2_MD = '## Second\n\n| a | b |\n| - | - |\n| 1 | 2 |\n';

const FILES: Record<string, string> = {
  'META-INF/container.xml': CONTAINER,
  'OPS/book.opf': OPF,
  'OPS/nav.xhtml': NAV,
  'OPS/text/ch1.md': CH1_MD,
  'OPS/text/ch1.xhtml': CH1_XHTML,
  'OPS/text/ch2.markdown': CH2_MD,
  'OPS/images/pic.png': 'png-bytes',
};

type Section = {
  load: () => Promise<string>;
  unload: () => void;
  loadText: () => Promise<string | null>;
  createDocument: () => Promise<Document>;
};

const openEpub = async () => {
  const epub = new EPUB({
    entries: Object.keys(FILES).map((filename) => ({ filename })),
    loadText: async (name: string) => FILES[name] ?? null,
    loadBlob: async (name: string) => (FILES[name] == null ? null : new Blob([FILES[name]!])),
    getSize: (name: string) => FILES[name]?.length ?? 0,
    sha1: undefined,
  });
  await epub.init();
  return {
    sections: (epub.sections ?? []) as Section[],
    transformTarget: epub.transformTarget as EventTarget,
  };
};

const collectData = (target: EventTarget) => {
  const seen: { name: string; type: string; data: unknown }[] = [];
  target.addEventListener('data', (e) => {
    const { detail } = e as CustomEvent;
    seen.push({ name: detail.name, type: detail.type, data: detail.data });
  });
  return seen;
};

const originalCreate = URL.createObjectURL;
const originalRevoke = URL.revokeObjectURL;

beforeEach(() => {
  let nextId = 0;
  URL.createObjectURL = () => `blob:test/${nextId++}`;
  URL.revokeObjectURL = () => {};
});

afterEach(() => {
  setMarkdownRenderer(null);
  URL.createObjectURL = originalCreate;
  URL.revokeObjectURL = originalRevoke;
});

describe('EPUB Markdown chapters', () => {
  it('renders a text/markdown spine item as XHTML and rewrites its image path', async () => {
    setMarkdownRenderer(renderMarkdownXhtml);
    const { sections, transformTarget } = await openEpub();
    const seen = collectData(transformTarget);

    await sections[0]!.load();

    const chapter = seen.find((d) => d.name === 'OPS/text/ch1.md')!;
    expect(chapter.type).toBe('application/xhtml+xml');
    const xhtml = (await chapter.data) as string;
    expect(xhtml).toContain('<strong>world</strong>');
    expect(xhtml).not.toContain('不应显示');
    // 图片作为 manifest 资源被加载并替换成 blob URL
    expect(seen.some((d) => d.name === 'OPS/images/pic.png')).toBe(true);
    expect(xhtml).not.toContain('../images/pic.png');
  });

  it('detects a Markdown chapter by extension when the media type is generic', async () => {
    setMarkdownRenderer(renderMarkdownXhtml);
    const { sections } = await openEpub();

    const doc = await sections[1]!.createDocument();

    expect(doc.querySelector('h2')?.textContent).toBe('Second');
    expect(doc.querySelectorAll('td')).toHaveLength(2);
  });

  it('gives loadText and createDocument the same rendered markup', async () => {
    let renders = 0;
    setMarkdownRenderer(async (text: string) => {
      renders++;
      return renderMarkdownXhtml(text);
    });
    const { sections } = await openEpub();

    const [text, doc] = await Promise.all([sections[0]!.loadText(), sections[0]!.createDocument()]);

    expect(text).toContain('id="chapter-one"');
    expect(text).not.toContain('# Chapter One');
    expect(doc.getElementById('chapter-one')?.textContent).toBe('Chapter One');
    expect(renders).toBe(1);
  });

  it('falls back to the XHTML item when no renderer is registered', async () => {
    const { sections, transformTarget } = await openEpub();
    const seen = collectData(transformTarget);

    await sections[0]!.load();
    const doc = await sections[0]!.createDocument();

    expect(seen.some((d) => d.name === 'OPS/text/ch1.xhtml')).toBe(true);
    expect(seen.some((d) => d.name === 'OPS/text/ch1.md')).toBe(false);
    expect(doc.body.textContent).toContain('Fallback XHTML for other readers.');
  });
});

describe('renderMarkdownXhtml', () => {
  it('returns well-formed XHTML with heading anchors and chapter endnotes', async () => {
    const xhtml = await renderMarkdownXhtml(CH1_MD);
    const doc = new DOMParser().parseFromString(xhtml, 'application/xhtml+xml');

    expect(doc.querySelector('parsererror')).toBeNull();
    expect(doc.getElementById('chapter-one')).not.toBeNull();
    expect(doc.querySelector('[role="doc-noteref"]')?.textContent).toBe('1');
    expect(doc.querySelector('[role="doc-endnotes"] li')?.textContent).toContain('A note.');
    expect(doc.querySelector('img')?.getAttribute('src')).toBe('../images/pic.png');
  });
});
