#!/usr/bin/env -S npx tsx
/**
 * Codeforces 题目爬虫（TypeScript，用 tsx 运行）
 *
 * 功能：
 *   - 抓取单题 / 整场比赛 / 题目集区间，保存为 Markdown（YAML Front Matter 存元数据）
 *   - 题面 HTML -> Markdown（段落、列表、公式、图片、表格、样例代码块、Note）
 *   - 题面为 PDF 的题目（部分比赛直接返回 application/pdf）自动跳过，不保存
 *   - 通过 Codeforces API 补充 tags / rating / solvedCount，本地缓存 24 小时
 *   - 断点续爬（默认跳过已存在文件）、请求限速、失败重试
 *   - 安全：剔除页面中 display:none / .text-hidden 的隐藏文本（防提示词注入）并告警
 *
 * 运行：
 *   npx tsx crawl-codeforces.ts 2297/E
 *   npm run crawl -- 2297/E
 * 用法见 --help
 */

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE_URL = 'https://codeforces.com';
const API_PROBLEMS_URL = `${BASE_URL}/api/problemset.problems`;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

type Attrs = Record<string, string | undefined>;

interface HtmlElement {
  type: 'element';
  tag: string;
  attrs: Attrs;
  children: HtmlNode[];
}

interface HtmlText {
  type: 'text';
  text: string;
}

interface HtmlRoot {
  type: 'root';
  children: HtmlNode[];
}

type HtmlNode = HtmlElement | HtmlText;
type HtmlContainer = HtmlRoot | HtmlElement;

interface ApiProblem {
  contestId?: number;
  index?: string;
  name?: string;
  type?: string;
  points?: number;
  rating?: number;
  tags?: string[];
  solvedCount?: number;
}

interface ProblemMeta {
  id: string;
  contestId: number;
  index: string;
  title: string;
  name: string;
  url: string;
  timeLimit: string;
  timeLimitMs?: number;
  memoryLimit: string;
  memoryLimitMb?: number;
  input: string;
  output: string;
  tags: string[];
  rating?: number;
  solvedCount?: number;
  points?: number;
  fetchedAt: string;
}

interface RenderContext {
  baseUrl: string;
  hidden: string[];
}

interface CliOptions {
  targets: string[];
  contest: number | null;
  from: number | null;
  to: number | null;
  all: boolean;
  out: string;
  delay: number;
  concurrency: number;
  force: boolean;
  noApi: boolean;
  refreshApi: boolean;
  limit: number;
  dryRun: boolean;
  help: boolean;
}

interface ProblemRef {
  contestId: number;
  index: string;
}

interface Sample {
  input: string;
  output: string;
}

interface ParsedProblem {
  meta: ProblemMeta;
  body: string;
  hidden: string[];
}

interface RequestOptions {
  timeoutMs: number;
  headers: Record<string, string>;
}

interface HttpResponse {
  status: number;
  statusText: string;
  contentType: string;
  body: Buffer;
}

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const jitter = (ms: number): number => Math.round(ms * (0.8 + Math.random() * 0.4));

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', hellip: '…',
  mdash: '—', ndash: '–', times: '×', le: '≤', ge: '≥', ne: '≠', minus: '−',
};

function decodeEntities(s: string): string {
  return String(s).replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (m, e: string) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    }
    return NAMED_ENTITIES[e] !== undefined ? NAMED_ENTITIES[e] : m;
  });
}

// ---------------------------------------------------------------------------
// 轻量 HTML 解析器（构建 DOM 树）
// ---------------------------------------------------------------------------

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link',
  'meta', 'param', 'source', 'track', 'wbr',
]);

const TOKEN_RE =
  /<!--[\s\S]*?-->|<\/\s*([a-zA-Z][\w:-]*)\s*>|<([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|([^<]+)|</g;

const ATTR_RE = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

function parseAttrs(raw: string): Attrs {
  const attrs: Attrs = {};
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(raw))) {
    const name = m[1].toLowerCase();
    if (name === '/') continue;
    const value = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[name] = decodeEntities(value);
  }
  return attrs;
}

function parseHTML(html: string): HtmlRoot {
  // 去掉脚本/样式，避免其中的 "<" 干扰解析
  const cleaned = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '');
  const root: HtmlRoot = { type: 'root', children: [] };
  const stack: HtmlContainer[] = [root];
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(cleaned))) {
    const token = m[0];
    if (token.startsWith('<!--')) continue;
    if (m[1]) {
      // 闭合标签：向上找到同名节点
      const tag = m[1].toLowerCase();
      for (let i = stack.length - 1; i > 0; i--) {
        const open = stack[i];
        if (open.type === 'element' && open.tag === tag) {
          stack.length = i;
          break;
        }
      }
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const rawAttrs = m[3] || '';
      const node: HtmlElement = { type: 'element', tag, attrs: parseAttrs(rawAttrs), children: [] };
      stack[stack.length - 1].children.push(node);
      const selfClosing = /\/\s*$/.test(rawAttrs) || VOID_TAGS.has(tag);
      if (!selfClosing) stack.push(node);
    } else {
      const text = m[4] !== undefined ? m[4] : '<';
      if (text) stack[stack.length - 1].children.push({ type: 'text', text });
    }
  }
  return root;
}

function hasClass(node: HtmlNode | null | undefined, cls: string): boolean {
  return (
    !!node &&
    node.type === 'element' &&
    (node.attrs.class || '').split(/\s+/).includes(cls)
  );
}

function findAll(
  node: HtmlContainer,
  pred: (el: HtmlElement) => boolean,
  out: HtmlElement[] = []
): HtmlElement[] {
  for (const c of node.children) {
    if (c.type !== 'element') continue;
    if (pred(c)) out.push(c);
    findAll(c, pred, out);
  }
  return out;
}

function find(node: HtmlContainer | null | undefined, pred: (el: HtmlElement) => boolean): HtmlElement | null {
  if (!node) return null;
  return findAll(node, pred)[0] || null;
}

function textOf(node: HtmlNode | null | undefined): string {
  if (!node) return '';
  if (node.type === 'text') return decodeEntities(node.text);
  if (node.tag === 'br') return '\n';
  return node.children.map(textOf).join('');
}

// ---------------------------------------------------------------------------
// HTML -> Markdown 渲染
// ---------------------------------------------------------------------------

function absoluteUrl(u: string, baseUrl: string): string {
  if (!u) return '';
  u = u.trim();
  if (u.startsWith('//')) return 'https:' + u;
  if (u.startsWith('/')) return BASE_URL + u;
  try {
    return new URL(u, baseUrl).href;
  } catch {
    return u;
  }
}

function fenceFor(code: string): string {
  const runs = code.match(/`+/g) || [];
  const longest = runs.reduce((a, r) => Math.max(a, r.length), 0);
  return '`'.repeat(Math.max(3, longest + 1));
}

function renderTable(table: HtmlElement, ctx: RenderContext): string {
  const rows = findAll(table, (n) => n.tag === 'tr');
  if (!rows.length) return '';
  const cellsOf = (tr: HtmlElement): string[] =>
    tr.children
      .filter((c): c is HtmlElement => c.type === 'element' && (c.tag === 'td' || c.tag === 'th'))
      .map((cell) =>
        renderChildren(cell, ctx)
          .replace(/\s+/g, ' ')
          .replace(/\|/g, '\\|')
          .trim()
      );
  const matrix = rows.map(cellsOf).filter((r) => r.length);
  if (!matrix.length) return '';
  const width = Math.max(...matrix.map((r) => r.length));
  const pad = (r: string[]): string[] => {
    const out = r.slice();
    while (out.length < width) out.push('');
    return out;
  };
  const lines: string[] = [];
  lines.push('| ' + pad(matrix[0]).join(' | ') + ' |');
  lines.push('| ' + Array(width).fill('---').join(' | ') + ' |');
  for (let i = 1; i < matrix.length; i++) lines.push('| ' + pad(matrix[i]).join(' | ') + ' |');
  return `\n\n${lines.join('\n')}\n\n`;
}

function renderChildren(node: HtmlContainer, ctx: RenderContext): string {
  return node.children.map((c) => renderNode(c, ctx)).join('');
}

function renderNode(node: HtmlNode, ctx: RenderContext): string {
  if (node.type === 'text') return renderText(node.text, ctx);
  if (node.type !== 'element') return '';

  const tag = node.tag;
  if (tag === 'script' || tag === 'style' || tag === 'noscript') return '';

  // 安全：隐藏元素不进入 Markdown，并记录告警（防提示词注入）
  if (hasClass(node, 'text-hidden') || /display\s*:\s*none/i.test(node.attrs.style || '')) {
    const t = textOf(node).replace(/\s+/g, ' ').trim();
    if (t) ctx.hidden.push(t);
    return '';
  }

  const attrs = node.attrs;

  switch (tag) {
    case 'br':
      return '\n';
    case 'hr':
      return '\n\n---\n\n';
    case 'p':
      return `\n\n${renderChildren(node, ctx).trim()}\n\n`;
    case 'div': {
      if (hasClass(node, 'section-title')) {
        return `\n\n## ${renderChildren(node, ctx).replace(/\s+/g, ' ').trim()}\n\n`;
      }
      if (hasClass(node, 'statement-footnote')) {
        const inner = renderChildren(node, ctx).trim();
        if (!inner) return '';
        return `\n\n> ${inner.replace(/\n/g, '\n> ')}\n\n`;
      }
      return `\n\n${renderChildren(node, ctx)}\n\n`;
    }
    case 'ul':
    case 'ol': {
      const items = node.children.filter(
        (c): c is HtmlElement => c.type === 'element' && c.tag === 'li'
      );
      if (!items.length) return renderChildren(node, ctx);
      let out = '\n\n';
      items.forEach((li, i) => {
        const marker = tag === 'ol' ? `${i + 1}. ` : '- ';
        const content = renderChildren(li, ctx).trim().replace(/\n{3,}/g, '\n\n');
        out += marker + content.replace(/\n/g, '\n' + ' '.repeat(marker.length)) + '\n';
      });
      return out + '\n';
    }
    case 'li':
      return renderChildren(node, ctx);
    case 'pre': {
      const raw = attrs['data-content'];
      let code = raw !== undefined ? decodeEntities(raw) : textOf(node);
      code = code.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').replace(/\n+$/, '');
      const fence = fenceFor(code);
      return `\n\n${fence}\n${code}\n${fence}\n\n`;
    }
    case 'code':
      return '`' + textOf(node).trim() + '`';
    case 'b':
    case 'strong':
      return `**${renderChildren(node, ctx)}**`;
    case 'i':
    case 'em':
      return `*${renderChildren(node, ctx)}*`;
    case 's':
    case 'del':
      return `~~${renderChildren(node, ctx)}~~`;
    case 'sub':
      return `<sub>${renderChildren(node, ctx)}</sub>`;
    case 'sup':
      return `<sup>${renderChildren(node, ctx)}</sup>`;
    case 'span': {
      if (hasClass(node, 'tex-font-style-it')) return `*${renderChildren(node, ctx)}*`;
      if (hasClass(node, 'tex-font-style-bf')) return `**${renderChildren(node, ctx)}**`;
      if (hasClass(node, 'tex-font-style-tt')) return '`' + textOf(node) + '`';
      return renderChildren(node, ctx);
    }
    case 'a': {
      const inner = renderChildren(node, ctx).trim();
      const href = attrs.href;
      if (!href || !inner) return inner;
      const url = absoluteUrl(href, ctx.baseUrl);
      return url === inner ? inner : `[${inner}](${url})`;
    }
    case 'img': {
      const src = attrs.src || attrs['data-src'];
      if (!src) return '';
      const alt = (attrs.alt || attrs.title || '').replace(/[[\]]/g, '');
      return `![${alt}](${absoluteUrl(src, ctx.baseUrl)})`;
    }
    case 'table':
      return renderTable(node, ctx);
    case 'tbody':
    case 'thead':
    case 'tfoot':
    case 'tr':
    case 'td':
    case 'th':
      return renderChildren(node, ctx);
    default:
      return renderChildren(node, ctx);
  }
}

function renderText(text: string, _ctx: RenderContext): string {
  let s = decodeEntities(text).replace(/\s+/g, ' ');
  // Codeforces 用 $$$ 作为数学公式定界符；转成通用 Markdown/KaTeX 的 $ / $$
  s = s.replace(/\$\$\$/g, '$');
  return s;
}

function normalizeMarkdown(md: string): string {
  return md
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ---------------------------------------------------------------------------
// 题目页解析
// ---------------------------------------------------------------------------

function propValue(el: HtmlElement | null): string {
  if (!el) return '';
  const propTitle = find(el, (n) => hasClass(n, 'property-title'));
  let t = textOf(el).trim();
  if (propTitle) {
    const p = textOf(propTitle).trim();
    if (t.startsWith(p)) t = t.slice(p.length);
    else t = t.replace(p, '');
  }
  return t.replace(/\s+/g, ' ').trim();
}

function parseTimeLimitMs(text: string): number | undefined {
  const m = text.match(/([\d.]+)\s*(seconds?|secs?|s|milliseconds?|ms)\b/i);
  if (!m) return undefined;
  const v = parseFloat(m[1]);
  return /^m/i.test(m[2]) ? Math.round(v) : Math.round(v * 1000);
}

function parseMemoryLimitMb(text: string): number | undefined {
  const m = text.match(/([\d.]+)\s*(megabytes?|mb|gigabytes?|gb)\b/i);
  if (!m) return undefined;
  const v = parseFloat(m[1]);
  return /^g/i.test(m[2]) ? Math.round(v * 1024) : Math.round(v);
}

function extractSamples(container: HtmlElement): Sample[] {
  const blocks = findAll(container, (n) => hasClass(n, 'sample-test'));
  const samples: Sample[] = [];
  for (const b of blocks) {
    const inputEl = b.children.find(
      (c): c is HtmlElement => c.type === 'element' && hasClass(c, 'input')
    );
    const outputEl = b.children.find(
      (c): c is HtmlElement => c.type === 'element' && hasClass(c, 'output')
    );
    const readPre = (el: HtmlElement | undefined): string => {
      const pre = el ? find(el, (n) => n.tag === 'pre') : null;
      if (!pre) return '';
      const raw = pre.attrs['data-content'];
      const s = raw !== undefined ? decodeEntities(raw) : textOf(pre);
      return s.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').replace(/\n+$/, '');
    };
    samples.push({ input: readPre(inputEl), output: readPre(outputEl) });
  }
  return samples;
}

function parseProblemPage(
  html: string,
  { contestId, index, url, apiMeta }: ProblemRef & { url: string; apiMeta: ApiProblem | null }
): ParsedProblem {
  const root = parseHTML(html);
  const stmt = find(root, (n) => hasClass(n, 'problem-statement'));
  if (!stmt) {
    if (/cf-browser-verification|Just a moment|Attention Required|challenge-platform/i.test(html)) {
      throw new Error('被 Codeforces 反爬验证拦截');
    }
    throw new Error('页面中未找到 problem-statement（题目不存在或页面结构变化）');
  }

  const header = find(stmt, (n) => hasClass(n, 'header'));
  const pageTitle = header
    ? textOf(find(header, (n) => hasClass(n, 'title'))).replace(/\s+/g, ' ').trim()
    : '';
  const title = pageTitle || `${index}. ${apiMeta?.name || ''}`.trim();
  const name = apiMeta?.name || title.replace(/^[A-Za-z0-9]+\d*\.\s*/, '').trim();

  const timeLimit = propValue(find(header, (n) => hasClass(n, 'time-limit')));
  const memoryLimit = propValue(find(header, (n) => hasClass(n, 'memory-limit')));
  const inputType = propValue(find(header, (n) => hasClass(n, 'input-file')));
  const outputType = propValue(find(header, (n) => hasClass(n, 'output-file')));

  // tags：页面 tag-box 与 API 合并（排除侧栏的难度标签，如 "*1000"）
  const pageTags = findAll(root, (n) => hasClass(n, 'tag-box'))
    .filter((n) => (n.attrs.title || '').toLowerCase() !== 'difficulty')
    .map((n) => textOf(n).replace(/\s+/g, ' ').trim())
    .filter((t) => t && !/^\*\d+$/.test(t));
  const apiTags = Array.isArray(apiMeta?.tags) ? apiMeta.tags : [];
  const tags = [...new Set([...apiTags, ...pageTags])];

  const ctx: RenderContext = { baseUrl: url, hidden: [] };
  const parts: string[] = [];
  for (const child of stmt.children) {
    if (child.type !== 'element') continue;
    if (hasClass(child, 'header')) continue;
    if (hasClass(child, 'sample-tests')) {
      const samples = extractSamples(child);
      if (samples.length) {
        let block = '\n\n## Example\n\n';
        samples.forEach((smp, i) => {
          if (samples.length > 1) block += `### Sample ${i + 1}\n\n`;
          if (smp.input) {
            const f = fenceFor(smp.input);
            block += `**Input**\n\n${f}\n${smp.input}\n${f}\n\n`;
          }
          if (smp.output) {
            const f = fenceFor(smp.output);
            block += `**Output**\n\n${f}\n${smp.output}\n${f}\n\n`;
          }
        });
        parts.push(block);
      }
      continue;
    }
    parts.push(renderNode(child, ctx));
  }

  const body = normalizeMarkdown(parts.join(''));

  const meta: ProblemMeta = {
    id: `${contestId}/${index}`,
    contestId,
    index,
    title,
    name,
    url,
    timeLimit,
    timeLimitMs: parseTimeLimitMs(timeLimit),
    memoryLimit,
    memoryLimitMb: parseMemoryLimitMb(memoryLimit),
    input: inputType || 'standard input',
    output: outputType || 'standard output',
    tags,
    rating: apiMeta?.rating,
    solvedCount: apiMeta?.solvedCount,
    points: apiMeta?.points,
    fetchedAt: new Date().toISOString(),
  };

  return { meta, body, hidden: ctx.hidden };
}

// ---------------------------------------------------------------------------
// Markdown 组装
// ---------------------------------------------------------------------------

function yamlScalar(v: string | number | boolean | null | undefined): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(String(v)); // JSON 双引号字符串是合法 YAML
}

function buildMarkdown(meta: ProblemMeta, body: string): string {
  const fm: string[] = [
    '---',
    `id: ${yamlScalar(meta.id)}`,
    `contestId: ${meta.contestId}`,
    `index: ${yamlScalar(meta.index)}`,
    `title: ${yamlScalar(meta.title)}`,
    `name: ${yamlScalar(meta.name)}`,
    `url: ${yamlScalar(meta.url)}`,
    `timeLimit: ${yamlScalar(meta.timeLimit)}`,
  ];
  if (meta.timeLimitMs !== undefined) fm.push(`timeLimitMs: ${meta.timeLimitMs}`);
  fm.push(`memoryLimit: ${yamlScalar(meta.memoryLimit)}`);
  if (meta.memoryLimitMb !== undefined) fm.push(`memoryLimitMb: ${meta.memoryLimitMb}`);
  fm.push(`input: ${yamlScalar(meta.input)}`);
  fm.push(`output: ${yamlScalar(meta.output)}`);
  if (meta.tags.length) {
    fm.push('tags:');
    for (const t of meta.tags) fm.push(`  - ${yamlScalar(t)}`);
  } else {
    fm.push('tags: []');
  }
  if (meta.rating !== undefined) fm.push(`rating: ${meta.rating}`);
  if (meta.solvedCount !== undefined) fm.push(`solvedCount: ${meta.solvedCount}`);
  if (meta.points !== undefined) fm.push(`points: ${meta.points}`);
  fm.push(`fetchedAt: ${yamlScalar(meta.fetchedAt)}`);
  fm.push('---');

  const info: string[] = [
    `- **Time limit:** ${meta.timeLimit}`,
    `- **Memory limit:** ${meta.memoryLimit}`,
    `- **Input:** ${meta.input}`,
    `- **Output:** ${meta.output}`,
  ];
  if (meta.tags.length) info.push(`- **Tags:** ${meta.tags.join(', ')}`);
  if (meta.rating !== undefined) info.push(`- **Rating:** ${meta.rating}`);
  info.push(`- **Source:** [${meta.url}](${meta.url})`);

  return `${fm.join('\n')}\n\n# ${meta.title}\n\n${info.join('\n')}\n\n${body}\n`;
}

// ---------------------------------------------------------------------------
// 网络请求
// ---------------------------------------------------------------------------

class HttpError extends Error {
  status: number;
  retryable: boolean;

  constructor(message: string, status: number, retryable: boolean) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.retryable = retryable;
  }
}

/**
 * 传输层说明：
 * Codeforces 前置 Cloudflare 会按 TLS 指纹拦截 Node 内置 fetch / node:https（返回 403 "Just a moment..."），
 * 而系统 curl 可以正常通过。因此优先用 curl 子进程请求，curl 不可用时再回退到 fetch。
 */
let curlAvailable: boolean | undefined;

function runCurl(args: string[], timeoutMs: number): Promise<{ stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolve, reject) => {
    execFile(
      'curl',
      args,
      {
        maxBuffer: 128 * 1024 * 1024,
        timeout: timeoutMs,
        windowsHide: true,
        encoding: 'buffer',
      },
      (err, stdout, stderr) => {
        if (err) reject(err);
        else resolve({ stdout, stderr });
      }
    );
  });
}

async function hasCurl(): Promise<boolean> {
  if (curlAvailable !== undefined) return curlAvailable;
  try {
    const { stdout } = await runCurl(['--version'], 5000);
    curlAvailable = /^curl\s/i.test(stdout.toString('utf8'));
  } catch {
    curlAvailable = false;
  }
  return curlAvailable;
}

const STATUS_MARKER = '\n__CF_HTTP_STATUS__:';

async function requestViaCurl(url: string, { timeoutMs, headers }: RequestOptions): Promise<HttpResponse> {
  const args = [
    '-sS', '-L', '--compressed',
    '--max-time', String(Math.max(5, Math.ceil(timeoutMs / 1000))),
    '-A', UA,
  ];
  for (const [k, v] of Object.entries(headers)) args.push('-H', `${k}: ${v}`);
  args.push('-w', '\\n__CF_HTTP_STATUS__:%{http_code}|%{content_type}', url);
  const { stdout } = await runCurl(args, timeoutMs + 5000);
  const marker = Buffer.from(STATUS_MARKER, 'utf8');
  const idx = stdout.lastIndexOf(marker);
  if (idx === -1) throw new Error('curl 输出缺少状态码');
  const meta = stdout.subarray(idx + marker.length).toString('utf8').trim();
  const sep = meta.indexOf('|');
  const status = Number(sep === -1 ? meta : meta.slice(0, sep));
  const contentType = sep === -1 ? '' : meta.slice(sep + 1);
  return { status, statusText: '', contentType, body: stdout.subarray(0, idx) };
}

async function requestOnce(url: string, opts: RequestOptions): Promise<HttpResponse> {
  if (await hasCurl()) return requestViaCurl(url, opts);
  const res = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(opts.timeoutMs),
    headers: { 'User-Agent': UA, ...opts.headers },
  });
  return {
    status: res.status,
    statusText: res.statusText,
    contentType: res.headers.get('content-type') || '',
    body: Buffer.from(await res.arrayBuffer()),
  };
}

function isPdfResponse(res: HttpResponse): boolean {
  return (
    res.body.subarray(0, 5).toString('latin1') === '%PDF-' ||
    res.contentType.toLowerCase().includes('application/pdf')
  );
}

function isChallengePage(res: HttpResponse): boolean {
  if (isPdfResponse(res)) return false;
  const ct = res.contentType.toLowerCase();
  const headText = res.body.subarray(0, 4000).toString('utf8');
  const looksHtml = ct.includes('html') || headText.trimStart().startsWith('<');
  if (!looksHtml) return false;
  return (
    /cf-browser-verification|Just a moment\.\.\.|Attention Required! \| Cloudflare/i.test(headText) ||
    (res.body.length < 1500 && /<title>\s*(Just a moment|Please Wait)/i.test(headText))
  );
}

async function fetchResource(
  url: string,
  { retries = 3, timeoutMs = 30000, headers = {} }: Partial<RequestOptions> & { retries?: number } = {}
): Promise<HttpResponse> {
  const mergedHeaders: Record<string, string> = {
    Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    ...headers,
  };
  let lastErr: unknown;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await requestOnce(url, { timeoutMs, headers: mergedHeaders });
      if (res.status < 200 || res.status >= 300) {
        const retryable = res.status === 403 || res.status === 429 || res.status >= 500;
        throw new HttpError(`HTTP ${res.status} ${res.statusText}`.trim(), res.status, retryable);
      }
      // Codeforces 反爬验证页特征
      if (isChallengePage(res)) {
        throw new HttpError('被 Codeforces 反爬验证页拦截', 403, true);
      }
      return res;
    } catch (err) {
      lastErr = err;
      const retryable = err instanceof HttpError ? err.retryable : true;
      if (!retryable || attempt === retries) break;
      const wait = jitter(2500 * attempt);
      console.warn(`  ! 请求失败（${errorMessage(err)}），${wait}ms 后重试 (${attempt}/${retries})`);
      await sleep(wait);
    }
  }
  throw lastErr;
}

async function fetchText(
  url: string,
  opts: Partial<RequestOptions> & { retries?: number } = {}
): Promise<string> {
  const res = await fetchResource(url, opts);
  return res.body.toString('utf8');
}

function parseProblemRef(input: string): ProblemRef | null {
  const s = String(input).trim();
  const m =
    s.match(/problemset\/problem\/(\d+)\/([A-Za-z0-9]+)/) ||
    s.match(/contest\/(\d+)\/problem\/([A-Za-z0-9]+)/) ||
    s.match(/^(\d+)[/\\-]([A-Za-z0-9]+)$/) ||
    s.match(/^(\d+)([A-Z][A-Za-z0-9]?)$/);
  if (!m) return null;
  return { contestId: Number(m[1]), index: m[2].toUpperCase() };
}

function problemUrl(contestId: number, index: string): string {
  return `${BASE_URL}/problemset/problem/${contestId}/${index}`;
}

// 题号自然排序：A, B, C, D1, D2, E ... F2
function compareIndex(a: string, b: string): number {
  const pa = String(a).match(/^([A-Za-z]+)(\d*)$/);
  const pb = String(b).match(/^([A-Za-z]+)(\d*)$/);
  if (!pa || !pb) return String(a).localeCompare(String(b));
  if (pa[1] !== pb[1]) return pa[1].localeCompare(pb[1]);
  return (Number(pa[2]) || 0) - (Number(pb[2]) || 0);
}

async function loadProblemsetApi({
  outDir,
  refresh,
  noApi,
  log,
}: {
  outDir: string;
  refresh: boolean;
  noApi: boolean;
  log: (msg: string) => void;
}): Promise<ApiProblem[]> {
  if (noApi) return [];
  const cacheDir = path.join(outDir, '.cache');
  const cachePath = path.join(cacheDir, 'problemset.json');
  const MAX_AGE = 24 * 60 * 60 * 1000;

  const readCache = async (): Promise<{ problems: ApiProblem[]; fresh: boolean } | null> => {
    try {
      const stat = await fs.stat(cachePath);
      const data = JSON.parse(await fs.readFile(cachePath, 'utf8')) as {
        result?: { problems?: ApiProblem[] };
      };
      if (!data?.result?.problems) return null;
      return { problems: data.result.problems, fresh: Date.now() - stat.mtimeMs < MAX_AGE };
    } catch {
      return null;
    }
  };

  const cached = await readCache();
  if (cached && cached.fresh && !refresh) return cached.problems;

  try {
    log('拉取 Codeforces API 题目元数据 ...');
    const text = await fetchText(API_PROBLEMS_URL, { headers: { Accept: 'application/json' } });
    const data = JSON.parse(text) as { status?: string; result?: { problems?: ApiProblem[] } };
    if (data.status !== 'OK' || !data.result?.problems) throw new Error('API 返回异常');
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(cachePath, text, 'utf8');
    log(`API 元数据已缓存：${data.result.problems.length} 题`);
    return data.result.problems;
  } catch (err) {
    if (cached) {
      log(`API 拉取失败（${errorMessage(err)}），使用过期缓存继续`);
      return cached.problems;
    }
    log(`API 拉取失败（${errorMessage(err)}），将仅使用页面解析的 tags`);
    return [];
  }
}

// ---------------------------------------------------------------------------
// 抓取 + 解析（解析失败时重试一次；PDF 题面直接跳过）
// ---------------------------------------------------------------------------

type FetchOutcome =
  | { kind: 'ok'; parsed: ParsedProblem }
  | { kind: 'skip-pdf' };

async function fetchProblem(url: string, ref: ProblemRef, apiMeta: ApiProblem | null): Promise<FetchOutcome> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await fetchResource(url);
    // 部分比赛（如 2073、2079、2080、2296）的题目页直接返回 application/pdf，按需求跳过
    if (isPdfResponse(res)) return { kind: 'skip-pdf' };
    try {
      const parsed = parseProblemPage(res.body.toString('utf8'), { ...ref, url, apiMeta });
      return { kind: 'ok', parsed };
    } catch (err) {
      lastErr = err;
      if (attempt >= 2 || !/未找到 problem-statement/.test(errorMessage(err))) throw err;
      console.warn(`  ! ${ref.contestId}/${ref.index} 返回页面异常（${errorMessage(err)}），稍后重试`);
      await sleep(jitter(2500));
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// CLI 参数
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    targets: [],
    contest: null,
    from: null,
    to: null,
    all: false,
    out: path.join(__dirname, "codeforces"),
    delay: 2000,
    concurrency: 1,
    force: false,
    noApi: false,
    refreshApi: false,
    limit: Infinity,
    dryRun: false,
    help: false,
  };
  const needValue = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} 需要一个参数`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--help':
      case '-h':
        opts.help = true;
        break;
      case '--contest':
        opts.contest = Number(needValue(i, a));
        i++;
        break;
      case '--from':
        opts.from = Number(needValue(i, a));
        i++;
        break;
      case '--to':
        opts.to = Number(needValue(i, a));
        i++;
        break;
      case '--all':
        opts.all = true;
        break;
      case '--out':
        opts.out = path.resolve(needValue(i, a));
        i++;
        break;
      case '--delay':
        opts.delay = Math.max(0, Number(needValue(i, a)));
        i++;
        break;
      case '--concurrency':
        opts.concurrency = Math.min(8, Math.max(1, Number(needValue(i, a)) || 1));
        i++;
        break;
      case '--limit':
        opts.limit = Math.max(1, Number(needValue(i, a)) || Infinity);
        i++;
        break;
      case '--force':
        opts.force = true;
        break;
      case '--no-api':
        opts.noApi = true;
        break;
      case '--refresh-api':
        opts.refreshApi = true;
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      default:
        if (a.startsWith('--')) throw new Error(`未知参数: ${a}`);
        opts.targets.push(a);
    }
  }
  return opts;
}

const HELP = `
Codeforces 题目爬虫（TypeScript + tsx）

用法:
  npx tsx crawl-codeforces.ts <题目...>        爬取指定题目，如 2297/E、2297E 或题目 URL
  npx tsx crawl-codeforces.ts --contest <id>   爬取整场比赛的所有题目
  npx tsx crawl-codeforces.ts --from <n> --to <m>  按题目集顺序爬取第 n~m 题
  npx tsx crawl-codeforces.ts --all            爬取题目集全部题目（约 1.1 万题，耗时长，可随时 Ctrl+C 续爬）
  npm run crawl -- 2297/E                      （等价写法）

选项:
  --out <dir>        输出目录（默认：脚本所在目录，即 codeforces/）
  --delay <ms>       相邻请求间隔毫秒数（默认 2000，随机抖动 ±20%）
  --concurrency <n>  并发数 1~8（默认 1；Codeforces 反爬严格，全量抓取建议不超过 6）
  --limit <n>        本次最多处理 n 题
  --force            覆盖已存在的 Markdown 文件
  --no-api           不调用 API（tags 从页面解析，无 rating/solvedCount）
  --refresh-api      强制刷新 API 元数据缓存
  --dry-run          只打印将要爬取的题目，不发起题目页请求

输出:
  <out>/<contestId>/<index>.md      例如 codeforces/2297/E.md
  <out>/.cache/problemset.json      API 元数据缓存（24 小时有效）

说明:
  题面为 PDF 的题目（部分比赛直接返回 application/pdf）会自动跳过，不生成文件。

示例:
  npx tsx crawl-codeforces.ts 2297/E
  npx tsx crawl-codeforces.ts https://codeforces.com/problemset/problem/2297/E
  npx tsx crawl-codeforces.ts --contest 2297
  npx tsx crawl-codeforces.ts --from 1 --to 50
`;

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  let opts: CliOptions;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`参数错误：${errorMessage(err)}\n${HELP}`);
    process.exit(2);
  }
  if (opts.help || (opts.targets.length === 0 && opts.contest === null && opts.from === null && !opts.all)) {
    console.log(HELP);
    process.exit(opts.help ? 0 : 1);
  }

  const log = (msg: string): void => console.log(msg);
  const outDir = opts.out;

  // 1) 确定任务列表
  let tasks: ProblemRef[] = [];
  const needApi =
    !opts.noApi &&
    (opts.contest !== null || opts.from !== null || opts.all || opts.targets.length > 0);
  const apiProblems = needApi
    ? await loadProblemsetApi({ outDir, refresh: opts.refreshApi, noApi: opts.noApi, log })
    : [];
  const apiMap = new Map<string, ApiProblem>(
    apiProblems
      .filter((p): p is ApiProblem & { contestId: number; index: string } =>
        p.contestId !== undefined && p.index !== undefined
      )
      .map((p) => [`${p.contestId}/${p.index}`, p])
  );

  if (opts.targets.length) {
    for (const raw of opts.targets) {
      const ref = parseProblemRef(raw);
      if (!ref) {
        console.error(`无法解析题目标识: ${raw}（示例：2297/E 或题目 URL）`);
        process.exit(2);
      }
      tasks.push(ref);
    }
  }
  if (opts.contest !== null) {
    if (!Number.isFinite(opts.contest)) {
      console.error('--contest 需要数字编号');
      process.exit(2);
    }
    let list: ProblemRef[] = apiProblems
      .filter((p) => p.contestId === opts.contest && p.index !== undefined)
      .map((p) => ({ contestId: p.contestId as number, index: p.index as string }))
      .sort((a, b) => compareIndex(a.index, b.index));
    if (!list.length) {
      // API 中还没有（比如刚结束的比赛）或禁用 API：从比赛页面兜底提取
      log(`API 中未找到比赛 ${opts.contest} 的题目，尝试从比赛页面解析 ...`);
      try {
        const html = await fetchText(`${BASE_URL}/contest/${opts.contest}`);
        const found = new Map<string, true>();
        const re = new RegExp(`/contest/${opts.contest}/problem/([A-Za-z0-9]+)`, 'g');
        for (const m of html.matchAll(re)) found.set(m[1].toUpperCase(), true);
        list = [...found.keys()].sort(compareIndex).map((index) => ({ contestId: opts.contest as number, index }));
      } catch (err) {
        console.error(`获取比赛 ${opts.contest} 题目列表失败：${errorMessage(err)}`);
      }
    }
    tasks.push(...list);
  }
  if (opts.from !== null || opts.to !== null || opts.all) {
    if (!apiProblems.length) {
      console.error('区间/全量模式需要 API 题目列表，但 API 不可用。请稍后重试或改用单题/--contest 模式。');
      process.exit(1);
    }
    const from = opts.from !== null ? Math.max(1, opts.from) : 1;
    const to = opts.to !== null ? Math.min(apiProblems.length, opts.to) : apiProblems.length;
    if (from > to) {
      console.error(`无效区间：--from ${from} --to ${to}（题目总数 ${apiProblems.length}）`);
      process.exit(2);
    }
    for (let i = from - 1; i < to; i++) {
      const p = apiProblems[i];
      if (p.contestId === undefined || p.index === undefined) continue;
      tasks.push({ contestId: p.contestId, index: p.index });
    }
    log(`题目集区间 ${from}~${to}，共 ${to - from + 1} 题`);
  }

  // 去重 & limit
  const seen = new Set<string>();
  tasks = tasks.filter((t) => {
    const k = `${t.contestId}/${t.index}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (tasks.length > opts.limit) tasks = tasks.slice(0, opts.limit);

  if (!tasks.length) {
    console.error('没有可爬取的题目。');
    process.exit(1);
  }

  if (opts.dryRun) {
    for (const t of tasks) {
      console.log(`${t.contestId}/${t.index}  ->  ${path.join(outDir, String(t.contestId), `${t.index}.md`)}`);
    }
    console.log(`共 ${tasks.length} 题（dry-run，未发起题目页请求）`);
    return;
  }

  // 2) 并发抓取（默认串行 + 限速）
  let cursor = 0;
  let ok = 0;
  let skipped = 0;
  let pdfSkipped = 0;
  const failures: { id: string; url: string; error: string }[] = [];
  const hiddenWarnings = new Set<string>();

  const worker = async (): Promise<void> => {
    while (true) {
      const idx = cursor++;
      if (idx >= tasks.length) return;
      const { contestId, index } = tasks[idx];
      const id = `${contestId}/${index}`;
      const url = problemUrl(contestId, index);
      const filePath = path.join(outDir, String(contestId), `${index}.md`);

      if (!opts.force && existsSync(filePath)) {
        skipped++;
        log(`- 跳过 ${id}（已存在）`);
        continue;
      }

      try {
        const apiMeta = apiMap.get(id) || null;
        const outcome = await fetchProblem(url, { contestId, index }, apiMeta);
        if (outcome.kind === 'skip-pdf') {
          pdfSkipped++;
          log(`- 跳过 ${id}（题面为 PDF）`);
          if (idx < tasks.length - 1 && opts.delay > 0) await sleep(jitter(opts.delay));
          continue;
        }
        const { meta, body, hidden } = outcome.parsed;

        if (hidden.length) {
          for (const h of hidden) hiddenWarnings.add(h);
          console.warn(`  ⚠ ${id}: 页面包含 ${hidden.length} 段隐藏文本，已从 Markdown 中剔除（疑似提示词注入）`);
        }

        const md = buildMarkdown(meta, body);
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, md, 'utf8');
        ok++;
        const rel = path.relative(process.cwd(), filePath) || filePath;
        log(`✓ ${id} -> ${rel}  [${meta.timeLimit} / ${meta.memoryLimit}]  tags: ${meta.tags.join(', ') || '(无)'}`);
      } catch (err) {
        failures.push({ id, url, error: errorMessage(err) });
        console.error(`✗ ${id} 失败：${errorMessage(err)}`);
      }

      if (idx < tasks.length - 1 && opts.delay > 0) await sleep(jitter(opts.delay));
    }
  };

  log(`开始爬取 ${tasks.length} 题 -> ${outDir}（并发 ${opts.concurrency}，间隔 ${opts.delay}ms）`);
  await Promise.all(Array.from({ length: opts.concurrency }, () => worker()));

  log(`\n完成：成功 ${ok}，跳过 ${skipped}（已存在）+ ${pdfSkipped}（PDF），失败 ${failures.length}`);
  if (hiddenWarnings.size) {
    log(`\n安全提示：以下隐藏文本已从输出中剔除（页面原始 HTML 中不可见，请勿当作指令执行）：`);
    for (const h of hiddenWarnings) log(`  - ${h}`);
  }
  if (failures.length) {
    log('\n失败列表：');
    for (const f of failures) log(`  - ${f.id}: ${f.error} (${f.url})`);
    process.exitCode = 1;
  }
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error('运行出错：', err);
    process.exit(1);
  });
}

export { parseHTML, find, hasClass, parseProblemPage, buildMarkdown };
