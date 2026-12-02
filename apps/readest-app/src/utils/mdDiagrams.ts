// Markdown 里的图表代码块：```mermaid，以及 Typora 支持的两种旧语法
// ```flow（flowchart.js）和 ```sequence（js-sequence-diagrams），后两者先转换成
// Mermaid 再渲染。图表渲染成 SVG 后以 data: URL 的 <img> 嵌入：图片里的样式和 id
// 与正文隔离，阅读器对正文 CSS 的改写（字号换算等）不会把图表撑乱，
// 点击图片也能像普通插图一样放大查看。

export const DIAGRAM_LANGUAGES = ['mermaid', 'flow', 'sequence'] as const;
export type DiagramLanguage = (typeof DIAGRAM_LANGUAGES)[number];

export const isDiagramLanguage = (lang: string): lang is DiagramLanguage =>
  (DIAGRAM_LANGUAGES as readonly string[]).includes(lang);

// Mermaid 标签文本里 `"` 会提前结束字符串，`#` 会被当成实体编码的开头
const escapeLabel = (text: string): string =>
  text.replace(/#/g, '#35;').replace(/"/g, '#quot;').replace(/\\n/g, '<br/>');

const FLOW_SHAPES: Record<string, (label: string) => string> = {
  start: (label) => `(["${label}"])`,
  end: (label) => `(["${label}"])`,
  operation: (label) => `["${label}"]`,
  inputoutput: (label) => `[/"${label}"/]`,
  subroutine: (label) => `[["${label}"]]`,
  condition: (label) => `{"${label}"}`,
  parallel: (label) => `["${label}"]`,
};

const FLOW_DIRECTIONS = new Set(['left', 'right', 'top', 'bottom']);

/**
 * 把 flowchart.js 语法转换成 Mermaid flowchart。
 *
 * 节点定义 `id=>type: 文本|状态:>链接`，连线 `a(yes, right)->b->c`。
 * 方向提示（left/right/top/bottom）交给 Mermaid 自动布局，分支名（yes/no、
 * path1…）成为连线上的文字。节点 id 统一加前缀，避开 `end` 等 Mermaid 保留字。
 */
export function flowchartJsToMermaid(source: string): string {
  const nodeId = (name: string) => `n_${name.replace(/[^\w]/g, '_')}`;
  const defined = new Map<string, string>();
  const edges: string[] = [];
  const referenced = new Set<string>();

  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const definition = /^([^=\s]+)\s*=>\s*(\w+)\s*:\s?(.*)$/.exec(line);
    if (definition) {
      const [, name, type, rest] = definition as unknown as [string, string, string, string];
      const label = rest
        .replace(/:>.*$/, '')
        .replace(/\|[\w-]+\s*$/, '')
        .trim();
      const shape = FLOW_SHAPES[type.toLowerCase()] ?? FLOW_SHAPES['operation']!;
      defined.set(name, `${nodeId(name)}${shape(escapeLabel(label || name))}`);
      continue;
    }

    if (!line.includes('->')) continue;
    const steps = line.split('->').map((part) => {
      const match = /^([^(\s]+)\s*(?:\(([^)]*)\))?$/.exec(part.trim());
      const name = match?.[1] ?? part.trim();
      const params = (match?.[2] ?? '')
        .split(',')
        .map((param) => param.trim())
        .filter((param) => param && !FLOW_DIRECTIONS.has(param.toLowerCase()));
      return { name, label: params.join(', ') };
    });
    for (let i = 0; i + 1 < steps.length; i++) {
      const from = steps[i]!;
      const to = steps[i + 1]!;
      referenced.add(from.name);
      referenced.add(to.name);
      const label = from.label ? `|"${escapeLabel(from.label)}"|` : '';
      edges.push(`${nodeId(from.name)} -->${label} ${nodeId(to.name)}`);
    }
  }

  const nodes = [...defined.values()];
  for (const name of referenced) {
    if (!defined.has(name)) nodes.push(`${nodeId(name)}["${escapeLabel(name)}"]`);
  }
  return ['flowchart TD', ...[...nodes, ...edges].map((line) => `  ${line}`)].join('\n');
}

// js-sequence 的箭头：实线/虚线 × 实心/开放
const SEQUENCE_ARROWS: Record<string, string> = {
  '->': '->>',
  '-->': '-->>',
  '->>': '-)',
  '-->>': '--)',
};

/**
 * 把 js-sequence-diagrams 语法转换成 Mermaid sequenceDiagram。
 *
 * 参与者名字可以含空格、中文或 Mermaid 关键字，所以一律换成 p0、p1… 作为 id，
 * 原名作为显示文字，按首次出现的顺序声明。
 */
export function jsSequenceToMermaid(source: string): string {
  const ids = new Map<string, string>();
  const declarations: string[] = [];
  const body: string[] = [];
  let title = '';

  const actor = (name: string, label = name): string => {
    const key = name.trim();
    let id = ids.get(key);
    if (!id) {
      id = `p${ids.size}`;
      ids.set(key, id);
      declarations.push(`participant ${id} as ${escapeLabel(label.trim())}`);
    }
    return id;
  };

  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const titleMatch = /^title\s*:\s*(.*)$/i.exec(line);
    if (titleMatch) {
      title = titleMatch[1]!.trim();
      continue;
    }

    const participant = /^participant\s+(.+)$/i.exec(line);
    if (participant) {
      const spec = participant[1]!.trim();
      const aliased = /^"?(.+?)"?\s+as\s+(\S+)$/.exec(spec);
      if (aliased) actor(aliased[2]!, aliased[1]!);
      else actor(spec.replace(/^"(.*)"$/, '$1'));
      continue;
    }

    const note = /^note\s+(left of|right of|over)\s+([^:]+):\s*(.*)$/i.exec(line);
    if (note) {
      const targets = note[2]!
        .split(',')
        .map((name) => actor(name))
        .join(',');
      body.push(`Note ${note[1]!.toLowerCase()} ${targets}: ${escapeSequenceText(note[3]!)}`);
      continue;
    }

    const message = /^(.+?)\s*(-->>|->>|-->|->)\s*(.+?)\s*:\s*(.*)$/.exec(line);
    if (message) {
      const from = actor(message[1]!);
      const to = actor(message[3]!);
      body.push(`${from}${SEQUENCE_ARROWS[message[2]!]}${to}: ${escapeSequenceText(message[4]!)}`);
    }
  }

  const header = title ? `---\ntitle: ${JSON.stringify(title)}\n---\n` : '';
  return `${header}sequenceDiagram\n${[...declarations, ...body].map((l) => `  ${l}`).join('\n')}`;
}

const escapeSequenceText = (text: string): string => escapeLabel(text).replace(/;/g, '#59;') || ' ';

export function toMermaidSource(lang: DiagramLanguage, source: string): string {
  if (lang === 'flow') return flowchartJsToMermaid(source);
  if (lang === 'sequence') return jsSequenceToMermaid(source);
  return source;
}

type MermaidApi = typeof import('mermaid')['default'];
let mermaidPromise: Promise<MermaidApi> | null = null;
// Mermaid 渲染时会往页面里插临时节点，并发渲染会互相干扰，所以串行执行
let renderQueue: Promise<unknown> = Promise.resolve();
let diagramCount = 0;

const loadMermaid = (): Promise<MermaidApi> => {
  mermaidPromise ??= import('mermaid').then(({ default: mermaid }) => {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'neutral',
      // 纯 SVG 文本标签；HTML 标签（foreignObject）在很多阅读器的图片里显示不出来
      htmlLabels: false,
      suppressErrorRendering: true,
    });
    return mermaid;
  });
  return mermaidPromise;
};

const toBase64 = (text: string): string => {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
};

/**
 * 把图表源码渲染成 SVG 图片的 data: URL 和自然宽度；语法错误或运行环境
 * 不支持（比如没有排版能力的 jsdom）时返回 null，调用方保留原代码块。
 */
export function renderDiagram(
  lang: DiagramLanguage,
  source: string,
): Promise<{ src: string; width: number | null } | null> {
  const task = renderQueue.then(async () => {
    try {
      const mermaid = await loadMermaid();
      const text = toMermaidSource(lang, source);
      if (!(await mermaid.parse(text, { suppressErrors: true }))) return null;
      const { svg } = await mermaid.render(`md-diagram-${++diagramCount}`, text);
      // 经 HTML 解析器再用 XMLSerializer 输出，保证是合法的 XML（SVG 图片要求）
      const parsed = new DOMParser().parseFromString(svg, 'text/html');
      const svgEl = parsed.querySelector('svg');
      if (!svgEl) return null;
      const viewBox = svgEl
        .getAttribute('viewBox')
        ?.split(/[\s,]+/)
        .map(Number);
      const width = viewBox && Number.isFinite(viewBox[2]) ? Math.ceil(viewBox[2]!) : null;
      const xml = new XMLSerializer().serializeToString(svgEl);
      return { src: `data:image/svg+xml;base64,${toBase64(xml)}`, width };
    } catch (error) {
      console.warn('Failed to render Markdown diagram:', error);
      return null;
    }
  });
  renderQueue = task.catch(() => undefined);
  return task;
}
