#!/usr/bin/env -S npx tsx
/**
 * LeetCode 题目爬虫（TypeScript，用 tsx 运行）
 *
 * 功能：
 *   - 抓取 leetcode.com 公开题目集（默认跳过付费题），每题一个目录：leetcode/<4位题号>-<slug>/
 *   - 题面 HTML -> Markdown，YAML Front Matter 保存元数据（题号、难度、tags、通过率、链接等）
 *   - 同时抓取 leetcode.cn 的中文题面（存在中文版时保存 problem.zh-CN.md）
 *   - 抓取官方题解：solution.md / solution.zh-CN.md（正文为 Markdown，旧版 iframe 内嵌的 playground 代码会内联为代码块）
 *   - 抓取官方题解代码：每个语言一个文件 solution.<ext>（中文题解为 solution.zh-CN.<ext>），后缀按语言确定；
 *     同一语言有多个解法时取文章里最后一个解法（通常是最优解法），其余解法见 solution.md 正文
 *   - 断点续爬（默认跳过已存在的 problem.md）、请求限速、失败重试、429 自动冷却
 *
 * 目录结构：
 *   leetcode/0001-two-sum/
 *     problem.md            英文题面 + Front Matter
 *     problem.zh-CN.md      中文题面 + Front Matter（leetcode.cn 有中文版时）
 *     solution.md           英文官方题解
 *     solution.zh-CN.md     中文官方题解
 *     solution.cpp          英文官方题解代码（按语言，如 .cpp/.java/.py/.go/...）
 *     solution.zh-CN.java   中文官方题解代码（按语言）
 *
 * 运行：
 *   npx tsx crawl-leetcode.ts two-sum                 抓取指定题目
 *   npx tsx crawl-leetcode.ts --all                   抓取全部公开题
 *   npx tsx crawl-leetcode.ts --from 1 --to 100       抓取题号区间
 *   npx tsx crawl-leetcode.ts --limit 20              只抓前 20 道
 *   npm run crawl:leetcode -- --all
 * 用法见 --help
 */

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 4;
const COOLDOWN_BASE_MS = 4_000;
const LIST_TTL_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 100;

const DIFFICULTY_ZH: Record<string, string> = { Easy: '简单', Medium: '中等', Hard: '困难' };

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

interface CliOptions {
  slugs: string[];
  all: boolean;
  from: number | null;
  to: number | null;
  limit: number | null;
  concurrency: number;
  delay: number;
  out: string;
  force: boolean;
  cn: boolean;
  solution: boolean;
  includePaid: boolean;
  refreshList: boolean;
  dryRun: boolean;
  cookieEn: string;
  cookieCn: string;
  help: boolean;
}

interface HostConfig {
  key: 'en' | 'cn';
  origin: string;
  gqlUrl: string;
  cookie: string;
}

const EN: HostConfig = {
  key: 'en',
  origin: 'https://leetcode.com',
  gqlUrl: 'https://leetcode.com/graphql',
  cookie: '',
};
const CN: HostConfig = {
  key: 'cn',
  origin: 'https://leetcode.cn',
  gqlUrl: 'https://leetcode.cn/graphql/',
  cookie: '',
};

interface ProblemListItem {
  frontendQuestionId: string;
  title: string;
  titleSlug: string;
  difficulty: string;
  paidOnly: boolean;
  hasSolution: boolean;
  topicTags: { name: string; slug: string }[];
  acRate?: number;
}

interface Tag {
  name: string;
  slug: string;
  translatedName?: string | null;
}

interface SolutionArticle {
  id?: string | null;
  title?: string | null;
  content?: string | null;
  canSeeDetail?: boolean | null;
  paidOnly?: boolean | null;
}

interface QuestionEn {
  questionId: string;
  questionFrontendId: string;
  title: string;
  titleSlug: string;
  content: string | null;
  difficulty: string;
  topicTags: Tag[];
  hints: string[] | null;
  solution: SolutionArticle | null;
  isPaidOnly: boolean;
  hasSolution: boolean;
  stats: string | null;
}

interface QuestionCn {
  questionId: string;
  questionFrontendId: string;
  title: string;
  titleSlug: string;
  translatedTitle: string | null;
  translatedContent: string | null;
  content: string | null;
  difficulty: string;
  topicTags: Tag[];
  hints: string[] | null;
  solution: SolutionArticle | null;
  isPaidOnly: boolean;
  stats: string | null;
}

interface Playground {
  uuid: string;
  name: string;
  selectedLangSlug: string | null;
  codes: Map<string, string>;
}

interface PlaygroundFetch {
  self: Playground;
  siblings: Playground[];
}

interface Approach {
  index: number;
  codes: Map<string, string>;
}

type SolutionResult =
  | { status: 'ok'; articleId: string | null; articleTitle: string; markdown: string; approaches: Approach[]; primaryByLang: Map<string, string> }
  | { status: 'locked' };

interface ProblemRecord {
  en: QuestionEn;
  cn: QuestionCn | null;
  enSolution: SolutionResult | null;
  cnSolution: SolutionResult | null;
  fetchedAt: string;
}

interface Target {
  slug: string;
  frontendId?: string;
  title?: string;
}

interface HtmlElement {
  type: 'element';
  tag: string;
  attrs: Record<string, string>;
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

interface RenderCtx {
  origin: string;
}

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const q = (v: string): string => JSON.stringify(v); // JSON 双引号字符串是合法 YAML 标量
const log = (msg: string): void => {
  console.log(msg);
};

function fmList(key: string, values: string[]): string[] {
  if (!values.length) return [`${key}: []`];
  return [`${key}:`, ...values.map((v) => `  - ${q(v)}`)];
}

function fmId(v: string): string {
  return /^\d+$/.test(v) ? v : q(v);
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', hellip: '…',
  mdash: '—', ndash: '–', times: '×', divide: '÷', plusmn: '±', deg: '°',
  le: '≤', ge: '≥', ne: '≠', minus: '−', infin: '∞', middot: '·', bull: '•',
};

function decodeEntities(s: string): string {
  return String(s).replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (m, e: string) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return NAMED_ENTITIES[e] !== undefined ? NAMED_ENTITIES[e] : m;
  });
}

// ---------------------------------------------------------------------------
// 语言 -> 文件后缀
// ---------------------------------------------------------------------------

const EXT_BY_LANG: Record<string, string> = {
  cpp: 'cpp', c: 'c', csharp: 'cs', java: 'java', javascript: 'js', typescript: 'ts',
  python: 'py', python3: 'py', pythondata: 'py', golang: 'go', go: 'go', rust: 'rs',
  kotlin: 'kt', swift: 'swift', ruby: 'rb', php: 'php', scala: 'scala', dart: 'dart',
  mysql: 'sql', mssql: 'sql', oraclesql: 'sql', postgresql: 'sql', bash: 'sh', shell: 'sh',
  elixir: 'ex', erlang: 'erl', racket: 'rkt', r: 'r', perl: 'pl', lua: 'lua', haskell: 'hs',
  cangjie: 'cj',
};

function extForLang(langSlug: string): string {
  const hit = EXT_BY_LANG[langSlug.toLowerCase()];
  if (hit) return hit;
  const cleaned = langSlug.toLowerCase().replace(/[^a-z0-9]/g, '');
  return cleaned || 'txt';
}

const FENCE_LANG_MAP: Record<string, string> = {
  'c++': 'cpp', cpp: 'cpp', cxx: 'cpp', c: 'c', 'c#': 'csharp', csharp: 'csharp',
  java: 'java', python: 'python', python3: 'python3', py: 'python3', pythondata: 'pythondata',
  javascript: 'javascript', js: 'javascript', typescript: 'typescript', ts: 'typescript',
  go: 'golang', golang: 'golang', rust: 'rust', rs: 'rust', kotlin: 'kotlin', kt: 'kotlin',
  swift: 'swift', ruby: 'ruby', rb: 'ruby', php: 'php', scala: 'scala', dart: 'dart',
  mysql: 'mysql', sql: 'mysql', mssql: 'mssql', oraclesql: 'oraclesql', postgresql: 'postgresql',
  bash: 'bash', shell: 'bash', sh: 'bash', elixir: 'elixir', erlang: 'erlang', racket: 'racket',
  r: 'r', perl: 'perl', lua: 'lua', haskell: 'haskell', cangjie: 'cangjie',
};

// 同一后缀冲突时（python / python3 都是 .py）优先保留的语言
const LANG_PRIORITY: Record<string, number> = { python3: 0, python: 1 };

// 旧版题解 playground 里内联代码时优先选择的语言
const INLINE_PREF_LANGS = ['cpp', 'java', 'python3', 'python', 'javascript', 'typescript', 'golang', 'c', 'csharp', 'rust'];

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

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(raw))) {
    const name = m[1].toLowerCase();
    if (name === '/') continue;
    attrs[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

function parseHTML(html: string): HtmlRoot {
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

function textOf(node: HtmlNode | null | undefined): string {
  if (!node) return '';
  if (node.type === 'text') return decodeEntities(node.text);
  if (node.tag === 'br') return '\n';
  return node.children.map(textOf).join('');
}

function findAll(node: HtmlContainer, pred: (el: HtmlElement) => boolean, out: HtmlElement[] = []): HtmlElement[] {
  for (const c of node.children) {
    if (c.type !== 'element') continue;
    if (pred(c)) out.push(c);
    findAll(c, pred, out);
  }
  return out;
}

// ---------------------------------------------------------------------------
// HTML -> Markdown（针对 LeetCode 题面 HTML）
// ---------------------------------------------------------------------------

function absoluteUrl(u: string, origin: string): string {
  if (!u) return '';
  u = u.trim();
  if (u.startsWith('//')) return 'https:' + u;
  if (u.startsWith('/')) return origin + u;
  return u;
}

function fenceFor(code: string): string {
  const runs = code.match(/`+/g) || [];
  const longest = runs.reduce((a, r) => Math.max(a, r.length), 0);
  return '`'.repeat(Math.max(3, longest + 1));
}

function inlineCode(t: string): string {
  if (!t) return '';
  const runs = t.match(/`+/g) || [];
  const longest = runs.reduce((a, r) => Math.max(a, r.length), 0);
  const fence = '`'.repeat(longest + 1);
  return longest ? `${fence} ${t} ${fence}` : `${fence}${t}${fence}`;
}

function renderText(text: string): string {
  return decodeEntities(text).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ');
}

function renderTable(table: HtmlElement, ctx: RenderCtx): string {
  const rows = findAll(table, (n) => n.tag === 'tr');
  if (!rows.length) return '';
  const cellsOf = (tr: HtmlElement): string[] =>
    tr.children
      .filter((c): c is HtmlElement => c.type === 'element' && (c.tag === 'td' || c.tag === 'th'))
      .map((cell) => renderChildren(cell, ctx).replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim());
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

function renderChildren(node: HtmlContainer, ctx: RenderCtx): string {
  let out = '';
  for (const c of node.children) {
    // 根节点下块级元素之间的纯空白文本直接丢弃，避免段首多出空格
    if (c.type === 'text' && node.type === 'root' && !c.text.trim()) continue;
    out += renderNode(c, ctx);
  }
  return out;
}

/** 行内强调：保留内侧首尾空白并移到标记外面，避免 `**Follow-up: **Can` 这类丢失空格的问题 */
function renderEmphasis(node: HtmlElement, ctx: RenderCtx, marker: string): string {
  const inner = renderChildren(node, ctx);
  const core = inner.trim();
  if (!core) return '';
  const lead = inner.slice(0, inner.length - inner.trimStart().length).replace(/\s+/g, ' ');
  const trail = inner.slice(inner.trimEnd().length).replace(/\s+/g, ' ');
  return lead + marker + core + marker + trail;
}

/** `<code>` 内的文本：把 <sup>/<sub> 转成 ^ / _，避免 10<sup>4</sup> 变成 104 */
function codeText(node: HtmlContainer): string {
  let out = '';
  for (const c of node.children) {
    if (c.type === 'text') {
      out += decodeEntities(c.text).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ');
    } else if (c.tag === 'br') {
      out += ' ';
    } else if (c.tag === 'sup') {
      out += `^${codeText(c).trim()}`;
    } else if (c.tag === 'sub') {
      out += `_${codeText(c).trim()}`;
    } else if (c.tag === 'script' || c.tag === 'style') {
      continue;
    } else {
      out += codeText(c);
    }
  }
  return out;
}

function renderNode(node: HtmlNode, ctx: RenderCtx): string {
  if (node.type === 'text') return renderText(node.text);

  const tag = node.tag;
  if (tag === 'script' || tag === 'style' || tag === 'noscript') return '';
  if (/display\s*:\s*none/i.test(node.attrs.style || '')) return '';

  switch (tag) {
    case 'br':
      return '\n';
    case 'hr':
      return '\n\n---\n\n';
    case 'p':
    case 'div':
    case 'section': {
      const inner = renderChildren(node, ctx).trim();
      return inner ? `\n\n${inner}\n\n` : '';
    }
    case 'blockquote': {
      const inner = renderChildren(node, ctx).trim();
      if (!inner) return '';
      return '\n\n' + inner.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n') + '\n\n';
    }
    case 'ul':
    case 'ol': {
      const items = node.children.filter((c): c is HtmlElement => c.type === 'element' && c.tag === 'li');
      if (!items.length) return renderChildren(node, ctx);
      let out = '\n\n';
      items.forEach((li, i) => {
        const marker = tag === 'ol' ? `${i + 1}. ` : '- ';
        const content = renderChildren(li, ctx).trim().replace(/\n{3,}/g, '\n\n');
        if (!content) return;
        out += marker + content.replace(/\n/g, '\n' + ' '.repeat(marker.length)) + '\n';
      });
      return out + '\n';
    }
    case 'li':
      return renderChildren(node, ctx);
    case 'pre': {
      let code = textOf(node)
        .replace(/\r\n/g, '\n')
        .replace(/\u00a0/g, ' ')
        .replace(/[ \t]+$/gm, '')
        .replace(/^\n+|\n+$/g, '');
      if (!code.trim()) return '';
      const fence = fenceFor(code);
      return `\n\n${fence}\n${code}\n${fence}\n\n`;
    }
    case 'code':
      return inlineCode(codeText(node).replace(/\s+/g, ' ').trim());
    case 'b':
    case 'strong':
      return renderEmphasis(node, ctx, '**');
    case 'i':
    case 'em':
      return renderEmphasis(node, ctx, '*');
    case 's':
    case 'del':
    case 'strike':
      return renderEmphasis(node, ctx, '~~');
    case 'u': {
      const inner = renderChildren(node, ctx).trim();
      return inner ? `<u>${inner}</u>` : '';
    }
    case 'sup': {
      const inner = renderChildren(node, ctx).trim();
      return inner ? `<sup>${inner}</sup>` : '';
    }
    case 'sub': {
      const inner = renderChildren(node, ctx).trim();
      return inner ? `<sub>${inner}</sub>` : '';
    }
    case 'a': {
      const inner = renderChildren(node, ctx).trim();
      const href = node.attrs.href;
      if (!inner) return '';
      if (!href) return inner;
      const url = absoluteUrl(href, ctx.origin);
      return url === inner ? inner : `[${inner}](${url})`;
    }
    case 'img': {
      const src = node.attrs.src || node.attrs['data-src'];
      if (!src) return '';
      const alt = (node.attrs.alt || node.attrs.title || '').replace(/[[\]]/g, '');
      return `![${alt}](${absoluteUrl(src, ctx.origin)})`;
    }
    case 'table':
      return renderTable(node, ctx);
    default:
      return renderChildren(node, ctx);
  }
}

/** 代码块围栏感知的 Markdown 规范化：去掉行尾空白、压缩多余空行，代码块内部原样保留 */
function normalizeMarkdown(md: string): string {
  const lines = md.replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ').split('\n');
  const out: string[] = [];
  let fence: string | null = null;
  for (const raw of lines) {
    const m = raw.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      out.push(raw);
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && raw.trim() === m[1]) fence = null;
      continue;
    }
    const line = raw.replace(/[ \t]+$/, '');
    if (m) {
      fence = m[1];
      out.push(line);
      continue;
    }
    if (line === '' && (out.length === 0 || out[out.length - 1] === '')) continue;
    out.push(line);
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  while (out.length && out[0] === '') out.shift();
  return out.join('\n');
}

function htmlToMarkdown(html: string, origin: string): string {
  const root = parseHTML(html);
  return normalizeMarkdown(renderChildren(root, { origin }));
}

function renderHint(html: string, origin: string): string {
  const root = parseHTML(html);
  return normalizeMarkdown(renderChildren(root, { origin })).replace(/\n+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// 请求限速 + GraphQL 客户端
// ---------------------------------------------------------------------------

class Limiter {
  private active = 0;
  private queue: Array<() => void> = [];
  private gate: Promise<void> = Promise.resolve();
  private lastStart = 0;
  private cooldownUntil = 0;

  constructor(private readonly concurrency: number, private readonly delay: number) {}

  /** 请求之间的最小间隔 + 全局冷却，串行化保证不会同时放行 */
  private async waitTurn(): Promise<void> {
    const prev = this.gate;
    let release!: () => void;
    this.gate = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      for (;;) {
        const now = Date.now();
        const wait = Math.max(this.lastStart + this.delay - now, this.cooldownUntil - now);
        if (wait <= 0) break;
        await sleep(wait);
      }
      this.lastStart = Date.now();
    } finally {
      release();
    }
  }

  async acquire(): Promise<void> {
    if (this.active >= this.concurrency) {
      await new Promise<void>((r) => this.queue.push(r));
    }
    this.active++;
    await this.waitTurn();
  }

  release(): void {
    this.active--;
    const next = this.queue.shift();
    if (next) next();
  }

  cooldown(ms: number): void {
    this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + ms);
  }
}

let limiter = new Limiter(4, 150);

class RetryableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryableError';
  }
}

function isRetryable(err: unknown): boolean {
  if (err instanceof RetryableError) return true;
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
    if (/fetch failed|network|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket|other side closed/i.test(err.message)) return true;
  }
  return false;
}

async function gql<T>(
  host: HostConfig,
  query: string,
  variables: Record<string, unknown>,
  operationName: string
): Promise<T> {
  const body = JSON.stringify({ operationName, variables, query });
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: '*/*',
    Origin: host.origin,
    Referer: `${host.origin}/`,
    'User-Agent': UA,
  };
  if (host.cookie) headers.Cookie = host.cookie;

  let lastErr: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    await limiter.acquire();
    let retryDelay = 0;
    try {
      const res = await fetch(host.gqlUrl, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (res.status === 429 || res.status === 403 || res.status === 408 || res.status >= 500) {
        if (res.status === 429 || res.status === 403) limiter.cooldown(COOLDOWN_BASE_MS * attempt);
        const text = await res.text().catch(() => '');
        throw new RetryableError(`HTTP ${res.status}${text ? `: ${text.replace(/\s+/g, ' ').slice(0, 120)}` : ''}`);
      }

      const text = await res.text();
      let json: { data?: T; errors?: Array<{ message?: string }> };
      try {
        json = JSON.parse(text) as { data?: T; errors?: Array<{ message?: string }> };
      } catch {
        throw new RetryableError(`Invalid JSON response (HTTP ${res.status}): ${text.slice(0, 120)}`);
      }

      if (res.status >= 400) {
        const msg = (json.errors || []).map((e) => e.message || '').filter(Boolean).join('; ') || `HTTP ${res.status}`;
        throw new Error(`GraphQL ${host.key} error: ${msg}`);
      }
      if (Array.isArray(json.errors) && json.errors.length) {
        const msg = json.errors.map((e) => e.message || '').filter(Boolean).join('; ');
        if (/too many|rate limit|try again|temporar/i.test(msg)) throw new RetryableError(msg);
        throw new Error(`GraphQL ${host.key} error: ${msg}`);
      }
      if (json.data === undefined || json.data === null) {
        throw new RetryableError('Empty GraphQL response');
      }
      return json.data;
    } catch (err) {
      lastErr = err;
      if (!isRetryable(err) || attempt === MAX_ATTEMPTS) throw err;
      retryDelay = Math.min(15_000, 800 * 2 ** (attempt - 1)) + Math.round(Math.random() * 300);
      const target = variables.titleSlug ?? variables.uuid ?? '';
      log(`  retry ${host.key} ${operationName}(${String(target)}) in ${retryDelay}ms: ${errorMessage(err)}`);
    } finally {
      limiter.release();
    }
    if (retryDelay > 0) await sleep(retryDelay);
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

// ---------------------------------------------------------------------------
// GraphQL 查询
// ---------------------------------------------------------------------------

const LIST_QUERY = `query problemsetQuestionList($categorySlug: String, $limit: Int, $skip: Int, $filters: QuestionListFilterInput) {
  problemsetQuestionList: questionList(categorySlug: $categorySlug, limit: $limit, skip: $skip, filters: $filters) {
    total: totalNum
    questions: data {
      acRate
      difficulty
      frontendQuestionId: questionFrontendId
      paidOnly: isPaidOnly
      title
      titleSlug
      topicTags { name slug }
      hasSolution
    }
  }
}`;

const QUESTION_EN_QUERY = `query questionData($titleSlug: String!) {
  question(titleSlug: $titleSlug) {
    questionId
    questionFrontendId
    title
    titleSlug
    content
    difficulty
    topicTags { name slug }
    hints
    solution { id title content canSeeDetail paidOnly }
    isPaidOnly
    hasSolution
    stats
  }
}`;

const QUESTION_CN_QUERY = `query questionData($titleSlug: String!) {
  question(titleSlug: $titleSlug) {
    questionId
    questionFrontendId
    title
    titleSlug
    translatedTitle
    translatedContent
    content
    difficulty
    topicTags { name slug translatedName }
    hints
    solution { id title content canSeeDetail }
    isPaidOnly
    stats
  }
}`;

const PLAYGROUND_QUERY = `query playground($uuid: String!) {
  playground(uuid: $uuid) {
    uuid
    name
    selectedLangSlug
    playgroundcodeSet { langSlug code }
    folder {
      name
      playgroundSet {
        uuid
        name
        selectedLangSlug
        playgroundcodeSet { langSlug code }
      }
    }
  }
}`;

async function fetchProblemList(cacheDir: string, refresh: boolean): Promise<ProblemListItem[]> {
  const cacheFile = path.join(cacheDir, 'problemset.en.json');
  if (!refresh && existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(await fs.readFile(cacheFile, 'utf8')) as {
        fetchedAt?: string;
        questions?: ProblemListItem[];
      };
      if (cached?.questions?.length && cached.fetchedAt && Date.now() - Date.parse(cached.fetchedAt) < LIST_TTL_MS) {
        return cached.questions;
      }
    } catch {
      // 缓存损坏时忽略，重新抓取
    }
  }

  const questions: ProblemListItem[] = [];
  let total = Number.POSITIVE_INFINITY;
  for (let skip = 0; skip < total; skip += PAGE_SIZE) {
    const data = await gql<{ problemsetQuestionList: { total: number; questions: ProblemListItem[] } }>(
      EN,
      LIST_QUERY,
      { categorySlug: '', skip, limit: PAGE_SIZE, filters: {} },
      'problemsetQuestionList'
    );
    const page = data.problemsetQuestionList;
    total = page.total;
    questions.push(...page.questions);
    if (skip === 0) log(`Fetched leetcode.com problem list: ${total} problems`);
    if (!page.questions.length) break;
  }

  await fs.mkdir(cacheDir, { recursive: true });
  await fs.writeFile(
    cacheFile,
    JSON.stringify({ fetchedAt: new Date().toISOString(), total: questions.length, questions }),
    'utf8'
  );
  return questions;
}

async function fetchQuestionEn(slug: string): Promise<QuestionEn | null> {
  const data = await gql<{ question: QuestionEn | null }>(EN, QUESTION_EN_QUERY, { titleSlug: slug }, 'questionData');
  return data.question ?? null;
}

async function fetchQuestionCn(slug: string): Promise<QuestionCn | null> {
  const data = await gql<{ question: QuestionCn | null }>(CN, QUESTION_CN_QUERY, { titleSlug: slug }, 'questionData');
  return data.question ?? null;
}

function toPlayground(raw: any): Playground {
  const codes = new Map<string, string>();
  for (const c of raw?.playgroundcodeSet ?? []) {
    if (c && typeof c.langSlug === 'string' && typeof c.code === 'string' && !codes.has(c.langSlug)) {
      codes.set(c.langSlug, c.code);
    }
  }
  return {
    uuid: String(raw?.uuid ?? ''),
    name: String(raw?.name ?? ''),
    selectedLangSlug: typeof raw?.selectedLangSlug === 'string' ? raw.selectedLangSlug : null,
    codes,
  };
}

async function fetchPlayground(host: HostConfig, uuid: string): Promise<PlaygroundFetch | null> {
  try {
    const data = await gql<{ playground: any }>(host, PLAYGROUND_QUERY, { uuid }, 'playground');
    const pg = data.playground;
    if (!pg) return null;
    const self = toPlayground(pg);
    const siblings: Playground[] = [];
    for (const p of pg.folder?.playgroundSet ?? []) {
      if (p && p.uuid && p.uuid !== self.uuid) siblings.push(toPlayground(p));
    }
    return { self, siblings };
  } catch (err) {
    log(`  warn: failed to fetch playground ${uuid} (${host.key}): ${errorMessage(err)}`);
    return null;
  }
}

async function resolvePlaygrounds(host: HostConfig, uuids: string[]): Promise<Map<string, Playground>> {
  const known = new Map<string, Playground>();
  const out = new Map<string, Playground>();
  for (const uuid of uuids) {
    if (!known.has(uuid)) {
      const info = await fetchPlayground(host, uuid);
      if (info) {
        known.set(info.self.uuid, info.self);
        for (const sib of info.siblings) known.set(sib.uuid, sib);
      }
    }
    const pg = known.get(uuid);
    if (pg) out.set(uuid, pg);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 官方题解处理
// ---------------------------------------------------------------------------

const PLAYGROUND_IFRAME_RE = /<iframe\b[^>]*?\/playground\/([A-Za-z0-9]+)\/shared[^>]*>(?:\s*<\/iframe>)?/gi;
const FENCE_BLOCK_RE = /^```([^\n`]*)\n([\s\S]*?)\n?```[ \t]*$/gm;

function parseFenceInfo(info: string): { langSlug: string | null; known: boolean; pg: number | null } {
  const m = info.trim().match(/^([^\s[]+)(?:\s*\[pg(\d+)-[^\]]*\])?\s*$/);
  if (!m) return { langSlug: null, known: false, pg: null };
  const raw = m[1].toLowerCase();
  const mapped = FENCE_LANG_MAP[raw];
  // 已知语言，或带 LeetCode 代码标记 [pgN-xxx] 的块才算代码；
  // ```text / ```css / ```plaintext / ```input 之类是题解里的示意图/示例输出，不算代码
  return { langSlug: mapped ?? raw, known: !!mapped || m[2] !== undefined, pg: m[2] ? Number(m[2]) : null };
}

/** 新版题解：正文里直接内嵌 ```java [pg1-Java] 形式的代码块，按 pgN 分组为多个解法 */
function parseInlineApproaches(raw: string): Approach[] {
  const groups = new Map<number, Map<string, string>>();
  FENCE_BLOCK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FENCE_BLOCK_RE.exec(raw))) {
    const info = m[1].trim();
    const code = m[2];
    if (!info || !code.trim()) continue;
    const parsed = parseFenceInfo(info);
    if (!parsed.langSlug || !parsed.known) continue;
    const idx = parsed.pg ?? 1;
    if (!groups.has(idx)) groups.set(idx, new Map());
    const g = groups.get(idx)!;
    if (!g.has(parsed.langSlug)) g.set(parsed.langSlug, code);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, codes], i) => ({ index: i + 1, codes }));
}

function pickPlaygroundCode(pg: Playground): { langSlug: string; code: string } | null {
  if (!pg.codes.size) return null;
  if (pg.selectedLangSlug && pg.codes.has(pg.selectedLangSlug)) {
    return { langSlug: pg.selectedLangSlug, code: pg.codes.get(pg.selectedLangSlug)! };
  }
  for (const lang of INLINE_PREF_LANGS) {
    if (pg.codes.has(lang)) return { langSlug: lang, code: pg.codes.get(lang)! };
  }
  const first = pg.codes.entries().next().value as [string, string] | undefined;
  return first ? { langSlug: first[0], code: first[1] } : null;
}

/** 清洗题解 Markdown：去掉 [TOC]、把 playground iframe 替换为代码块、规整围栏 info string */
function cleanSolutionBody(raw: string, playgrounds: Map<string, Playground>): string {
  let md = raw.replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ');
  md = md.replace(/^\[TOC\][ \t]*$/m, '');

  if (playgrounds.size) {
    md = md.replace(PLAYGROUND_IFRAME_RE, (match, uuid: string) => {
      const pg = playgrounds.get(uuid);
      if (!pg) return match;
      const pick = pickPlaygroundCode(pg);
      if (!pick) return match;
      const code = pick.code.replace(/\r\n/g, '\n').replace(/\s+$/, '');
      return '```' + pick.langSlug + '\n' + code + '\n```';
    });
  }

  const lines = md.split('\n');
  const out: string[] = [];
  let fence: string | null = null;
  for (const rawLine of lines) {
    const fenceMatch = rawLine.match(/^(\s*)(`{3,}|~{3,})(.*)$/);
    if (fence) {
      out.push(rawLine);
      if (fenceMatch && fenceMatch[2][0] === fence[0] && rawLine.trim() === fenceMatch[2]) fence = null;
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[2];
      const info = fenceMatch[3].trim();
      if (info) {
        const parsed = parseFenceInfo(info);
        if (parsed.known && parsed.langSlug) {
          out.push(fenceMatch[1] + fenceMatch[2] + parsed.langSlug);
        } else {
          out.push(fenceMatch[1] + fenceMatch[2] + info.replace(/\s*\[pg\d+-[^\]]*\]\s*$/, '').trim());
        }
      } else {
        out.push(rawLine.replace(/[ \t]+$/, ''));
      }
      continue;
    }
    const line = rawLine.replace(/[ \t]+$/, '');
    if (line === '' && (out.length === 0 || out[out.length - 1] === '')) continue;
    out.push(line);
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  while (out.length && out[0] === '') out.shift();
  return out.join('\n');
}

/** 每个语言挑一份代码：从最后一个解法（通常最优）往前找，同一语言取最近一次出现 */
function pickPrimaryCode(approaches: Approach[]): Map<string, string> {
  const byExt = new Map<string, { langSlug: string; code: string }>();
  for (let i = approaches.length - 1; i >= 0; i--) {
    for (const [langSlug, code] of approaches[i].codes) {
      if (!code.trim()) continue;
      const ext = extForLang(langSlug);
      const cur = byExt.get(ext);
      if (!cur) {
        byExt.set(ext, { langSlug, code });
        continue;
      }
      const curRank = LANG_PRIORITY[cur.langSlug] ?? 99;
      const newRank = LANG_PRIORITY[langSlug] ?? 99;
      if (newRank < curRank) byExt.set(ext, { langSlug, code });
    }
  }
  const out = new Map<string, string>();
  for (const { langSlug, code } of byExt.values()) out.set(langSlug, code);
  return out;
}

async function processSolution(host: HostConfig, article: SolutionArticle | null | undefined): Promise<SolutionResult | null> {
  if (!article) return null;
  if (article.paidOnly || article.canSeeDetail === false) return { status: 'locked' };
  const raw = (article.content ?? '').replace(/\r\n/g, '\n').trim();
  if (!raw) return { status: 'locked' };

  const uuids = [...new Set([...raw.matchAll(/\/playground\/([A-Za-z0-9]+)\/shared/g)].map((m) => m[1]))];
  let playgrounds = new Map<string, Playground>();
  let approaches: Approach[];

  if (uuids.length) {
    playgrounds = await resolvePlaygrounds(host, uuids);
    approaches = uuids
      .map((uuid, i) => ({ index: i + 1, codes: playgrounds.get(uuid)?.codes ?? new Map<string, string>() }))
      .filter((a) => a.codes.size > 0);
  } else {
    approaches = parseInlineApproaches(raw);
  }

  return {
    status: 'ok',
    articleId: article.id ?? null,
    articleTitle: article.title ?? '',
    markdown: cleanSolutionBody(raw, playgrounds),
    approaches,
    primaryByLang: pickPrimaryCode(approaches),
  };
}

// ---------------------------------------------------------------------------
// Markdown 组装
// ---------------------------------------------------------------------------

function parseAcRate(stats: string | null | undefined): number | undefined {
  if (!stats) return undefined;
  try {
    const parsed = JSON.parse(stats) as { acRate?: string };
    const m = String(parsed.acRate ?? '').match(/([\d.]+)/);
    return m ? Number(m[1]) : undefined;
  } catch {
    return undefined;
  }
}

function hasOfficialSolution(rec: ProblemRecord): boolean {
  // API 的 hasSolution 偶尔与题解文章不一致（如 675 题 hasSolution=false 但文章可读），以实际抓到的为准
  return rec.en.hasSolution || rec.enSolution?.status === 'ok' || rec.enSolution?.status === 'locked';
}

function buildProblemEnMd(rec: ProblemRecord): string {
  const { en, cn, enSolution, cnSolution } = rec;
  const slug = en.titleSlug;
  const cnUrl = `https://leetcode.cn/problems/${slug}/`;
  const enUrl = `https://leetcode.com/problems/${slug}/`;
  const tags = en.topicTags.map((t) => t.name);
  const tagSlugs = en.topicTags.map((t) => t.slug);

  const fm: string[] = ['---'];
  fm.push(`id: ${fmId(en.questionFrontendId)}`);
  fm.push(`slug: ${q(slug)}`);
  fm.push(`title: ${q(en.title)}`);
  if (cn?.translatedTitle) fm.push(`titleZh: ${q(cn.translatedTitle)}`);
  fm.push(`difficulty: ${q(en.difficulty)}`);
  if (cn) fm.push(`difficultyZh: ${q(DIFFICULTY_ZH[en.difficulty] ?? cn.difficulty)}`);
  fm.push(...fmList('tags', tags));
  if (cn) {
    const tagsZh = en.topicTags.map((t) => cn.topicTags.find((x) => x.slug === t.slug)?.translatedName || t.name);
    fm.push(...fmList('tagsZh', tagsZh));
  }
  fm.push(...fmList('tagSlugs', tagSlugs));
  fm.push('locale: "en"');
  fm.push(`url: ${q(enUrl)}`);
  if (cn) fm.push(`cnUrl: ${q(cnUrl)}`);
  fm.push(`hasChinese: ${cn ? 'true' : 'false'}`);
  fm.push(`hasOfficialSolution: ${hasOfficialSolution(rec) ? 'true' : 'false'}`);
  if (enSolution?.status === 'locked') fm.push('solutionLocked: true');
  if (enSolution?.status === 'ok') fm.push(`solutionApproaches: ${enSolution.approaches.length}`);
  const enLangs = enSolution?.status === 'ok' ? [...enSolution.primaryByLang.keys()].sort() : [];
  fm.push(...fmList('solutionLanguages', enLangs));
  if (cn) {
    fm.push(`hasCnSolution: ${cnSolution?.status === 'ok' ? 'true' : 'false'}`);
    if (cnSolution?.status === 'ok') fm.push(`cnSolutionApproaches: ${cnSolution.approaches.length}`);
    const cnLangs = cnSolution?.status === 'ok' ? [...cnSolution.primaryByLang.keys()].sort() : [];
    fm.push(...fmList('cnSolutionLanguages', cnLangs));
  }
  const acRate = parseAcRate(en.stats);
  if (acRate !== undefined) fm.push(`acRate: ${acRate}`);
  fm.push(`fetchedAt: ${q(rec.fetchedAt)}`);
  fm.push('---');

  const parts: string[] = [`# ${en.questionFrontendId}. ${en.title}`];
  const content = (en.content ?? '').trim();
  parts.push(content ? htmlToMarkdown(content, EN.origin) : '_No description available._');
  const hints = (en.hints ?? []).map((h) => (h || '').trim()).filter(Boolean);
  if (hints.length) {
    parts.push('## Hints\n\n' + hints.map((h, i) => `${i + 1}. ${renderHint(h, EN.origin)}`).join('\n'));
  }
  return fm.join('\n') + '\n\n' + parts.join('\n\n') + '\n';
}

function buildProblemZhMd(rec: ProblemRecord): string {
  const { en, cn, enSolution, cnSolution } = rec;
  if (!cn) throw new Error('buildProblemZhMd requires a Chinese question');
  const slug = en.titleSlug;
  const zhTitle = cn.translatedTitle || cn.title;
  const enUrl = `https://leetcode.com/problems/${slug}/`;
  const cnUrl = `https://leetcode.cn/problems/${slug}/`;
  const tags = en.topicTags.map((t) => t.name);
  const tagsZh = en.topicTags.map((t) => cn.topicTags.find((x) => x.slug === t.slug)?.translatedName || t.name);
  const tagSlugs = en.topicTags.map((t) => t.slug);

  const fm: string[] = ['---'];
  fm.push(`id: ${fmId(en.questionFrontendId)}`);
  fm.push(`slug: ${q(slug)}`);
  fm.push(`title: ${q(zhTitle)}`);
  fm.push(`titleEn: ${q(en.title)}`);
  fm.push(`difficulty: ${q(en.difficulty)}`);
  fm.push(`difficultyZh: ${q(DIFFICULTY_ZH[en.difficulty] ?? cn.difficulty)}`);
  fm.push(...fmList('tags', tags));
  fm.push(...fmList('tagsZh', tagsZh));
  fm.push(...fmList('tagSlugs', tagSlugs));
  fm.push('locale: "zh-CN"');
  fm.push(`url: ${q(cnUrl)}`);
  fm.push(`enUrl: ${q(enUrl)}`);
  fm.push('hasChinese: true');
  fm.push(`hasOfficialSolution: ${hasOfficialSolution(rec) ? 'true' : 'false'}`);
  if (enSolution?.status === 'locked') fm.push('solutionLocked: true');
  if (enSolution?.status === 'ok') fm.push(`solutionApproaches: ${enSolution.approaches.length}`);
  const enLangs = enSolution?.status === 'ok' ? [...enSolution.primaryByLang.keys()].sort() : [];
  fm.push(...fmList('solutionLanguages', enLangs));
  fm.push(`hasCnSolution: ${cnSolution?.status === 'ok' ? 'true' : 'false'}`);
  if (cnSolution?.status === 'ok') fm.push(`cnSolutionApproaches: ${cnSolution.approaches.length}`);
  const cnLangs = cnSolution?.status === 'ok' ? [...cnSolution.primaryByLang.keys()].sort() : [];
  fm.push(...fmList('cnSolutionLanguages', cnLangs));
  const acRate = parseAcRate(cn.stats);
  if (acRate !== undefined) fm.push(`acRate: ${acRate}`);
  fm.push(`fetchedAt: ${q(rec.fetchedAt)}`);
  fm.push('---');

  const parts: string[] = [`# ${en.questionFrontendId}. ${zhTitle}`];
  const content = (cn.translatedContent ?? '').trim();
  parts.push(content ? htmlToMarkdown(content, CN.origin) : '_暂无中文题面_');
  return fm.join('\n') + '\n\n' + parts.join('\n\n') + '\n';
}

function buildSolutionMd(
  rec: ProblemRecord,
  locale: 'en' | 'zh-CN',
  res: Extract<SolutionResult, { status: 'ok' }>,
  title: string,
  codePrefix: string
): string {
  const isCn = locale === 'zh-CN';
  const host = isCn ? CN : EN;
  const langs = [...res.primaryByLang.keys()].sort();
  const codeFiles = langs.map((lang) => `${codePrefix}.${extForLang(lang)}`);

  const fm: string[] = ['---'];
  fm.push(`id: ${fmId(rec.en.questionFrontendId)}`);
  fm.push(`slug: ${q(rec.en.titleSlug)}`);
  fm.push(`title: ${q(title)}`);
  fm.push(`locale: ${q(locale)}`);
  fm.push(`url: ${q(`${host.origin}/problems/${rec.en.titleSlug}/solution/`)}`);
  if (res.articleId) fm.push(`articleId: ${q(res.articleId)}`);
  fm.push(`approaches: ${res.approaches.length}`);
  fm.push(...fmList('languages', langs));
  fm.push(...fmList('codeFiles', codeFiles));
  fm.push(`fetchedAt: ${q(rec.fetchedAt)}`);
  fm.push('---');

  const body = res.markdown.trim();
  return fm.join('\n') + '\n\n' + (body ? `# ${title}\n\n${body}` : `# ${title}`) + '\n';
}

function codeFileContent(code: string): string {
  return code.replace(/\r\n/g, '\n').replace(/\s+$/, '') + '\n';
}

// ---------------------------------------------------------------------------
// 单题爬取
// ---------------------------------------------------------------------------

function problemDirName(frontendId: string, slug: string): string {
  const idStr = String(frontendId);
  const padded = /^\d+$/.test(idStr) ? idStr.padStart(4, '0') : idStr;
  return `${padded}-${slug}`;
}

function cnUsable(cn: QuestionCn | null): QuestionCn | null {
  if (!cn) return null;
  return (cn.translatedContent ?? '').trim() ? cn : null;
}

type CrawlOutcome =
  | { status: 'ok'; dirName: string; cn: boolean; solLangs: string[]; solApproaches: number; solLocked: boolean; cnSolLangs: string[]; cnSolApproaches: number; ms: number }
  | { status: 'skipped'; dirName: string }
  | { status: 'skipped-paid'; dirName: string };

async function removeProblemDir(dir: string, outDir: string): Promise<void> {
  const resolved = path.resolve(dir);
  const base = path.resolve(outDir) + path.sep;
  if (!resolved.startsWith(base)) {
    throw new Error(`Refusing to remove directory outside output dir: ${dir}`);
  }
  await fs.rm(resolved, { recursive: true, force: true });
}

async function writeProblemFiles(dir: string, files: Map<string, string>): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  // problem.md 最后写入，作为“该题目已完整落盘”的标记（断点续爬据此跳过）
  const names = [...files.keys()].sort((a, b) => Number(a === 'problem.md') - Number(b === 'problem.md'));
  for (const name of names) {
    await fs.writeFile(path.join(dir, name), files.get(name)!, 'utf8');
  }
}

async function crawlOne(target: Target, opts: CliOptions): Promise<CrawlOutcome> {
  const started = Date.now();

  // 题目列表已知题号时，先做断点续爬判断，避免无谓请求
  if (target.frontendId) {
    const dirName = problemDirName(target.frontendId, target.slug);
    const dir = path.join(opts.out, dirName);
    if (!opts.force && existsSync(path.join(dir, 'problem.md'))) {
      return { status: 'skipped', dirName };
    }
  }

  const en = await fetchQuestionEn(target.slug);
  if (!en) throw new Error(`problem not found on leetcode.com: ${target.slug}`);

  const dirName = problemDirName(en.questionFrontendId, en.titleSlug);
  const dir = path.join(opts.out, dirName);

  if (en.isPaidOnly && !opts.includePaid) return { status: 'skipped-paid', dirName };
  if (!opts.force && existsSync(path.join(dir, 'problem.md'))) {
    return { status: 'skipped', dirName };
  }

  const cn = opts.cn ? cnUsable(await fetchQuestionCn(en.titleSlug)) : null;

  const enSolution = opts.solution ? await processSolution(EN, en.solution) : null;
  const cnSolution = opts.solution && cn ? await processSolution(CN, cn.solution) : null;
  const fetchedAt = new Date().toISOString();

  const rec: ProblemRecord = { en, cn, enSolution, cnSolution, fetchedAt };
  const files = new Map<string, string>();
  files.set('problem.md', buildProblemEnMd(rec));
  if (cn) files.set('problem.zh-CN.md', buildProblemZhMd(rec));

  if (enSolution?.status === 'ok') {
    const title = enSolution.articleTitle || en.title;
    files.set('solution.md', buildSolutionMd(rec, 'en', enSolution, title, 'solution'));
    for (const [lang, code] of enSolution.primaryByLang) {
      files.set(`solution.${extForLang(lang)}`, codeFileContent(code));
    }
  }
  if (cnSolution?.status === 'ok') {
    const title = cnSolution.articleTitle || cn?.translatedTitle || en.title;
    files.set('solution.zh-CN.md', buildSolutionMd(rec, 'zh-CN', cnSolution, title, 'solution.zh-CN'));
    for (const [lang, code] of cnSolution.primaryByLang) {
      files.set(`solution.zh-CN.${extForLang(lang)}`, codeFileContent(code));
    }
  }

  if (opts.force && existsSync(dir)) await removeProblemDir(dir, opts.out);
  await writeProblemFiles(dir, files);

  return {
    status: 'ok',
    dirName,
    cn: !!cn,
    solLangs: enSolution?.status === 'ok' ? [...enSolution.primaryByLang.keys()].sort() : [],
    solApproaches: enSolution?.status === 'ok' ? enSolution.approaches.length : 0,
    solLocked: enSolution?.status === 'locked',
    cnSolLangs: cnSolution?.status === 'ok' ? [...cnSolution.primaryByLang.keys()].sort() : [],
    cnSolApproaches: cnSolution?.status === 'ok' ? cnSolution.approaches.length : 0,
    ms: Date.now() - started,
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseIntStrict(v: string, name: string): number {
  if (!/^-?\d+$/.test(v)) throw new Error(`Invalid integer for ${name}: ${v}`);
  return parseInt(v, 10);
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    slugs: [],
    all: false,
    from: null,
    to: null,
    limit: null,
    concurrency: 4,
    delay: 150,
    out: path.join(__dirname, "leetcode"),
    force: false,
    cn: true,
    solution: true,
    includePaid: false,
    refreshList: false,
    dryRun: false,
    cookieEn: process.env.LEETCODE_COOKIE ?? '',
    cookieCn: process.env.LEETCODE_CN_COOKIE ?? '',
    help: false,
  };

  const need = (i: number, a: string): string => {
    const v = argv[i];
    if (v === undefined) throw new Error(`Missing value for ${a}`);
    return v;
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--all':
        opts.all = true;
        break;
      case '--from':
        opts.from = parseIntStrict(need(++i, a), a);
        break;
      case '--to':
        opts.to = parseIntStrict(need(++i, a), a);
        break;
      case '--limit':
        opts.limit = parseIntStrict(need(++i, a), a);
        break;
      case '--concurrency':
        opts.concurrency = Math.max(1, Math.min(8, parseIntStrict(need(++i, a), a)));
        break;
      case '--delay':
        opts.delay = Math.max(0, parseIntStrict(need(++i, a), a));
        break;
      case '--out':
        opts.out = path.resolve(need(++i, a));
        break;
      case '--force':
      case '-f':
        opts.force = true;
        break;
      case '--no-cn':
        opts.cn = false;
        break;
      case '--no-solution':
        opts.solution = false;
        break;
      case '--include-paid':
        opts.includePaid = true;
        break;
      case '--refresh-list':
        opts.refreshList = true;
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '--cookie':
        opts.cookieEn = need(++i, a);
        break;
      case '--cookie-cn':
        opts.cookieCn = need(++i, a);
        break;
      case '--help':
      case '-h':
        opts.help = true;
        break;
      default: {
        if (a.startsWith('-')) throw new Error(`Unknown option: ${a}`);
        // 支持直接传题目链接
        const slug = a
          .replace(/^https?:\/\/[^/]+\/problems\//, '')
          .replace(/[/?#].*$/, '')
          .trim();
        if (!slug) throw new Error(`Invalid problem slug: ${a}`);
        opts.slugs.push(slug);
      }
    }
  }
  return opts;
}

function printHelp(): void {
  console.log(`LeetCode 题目爬虫（TypeScript + tsx，零第三方依赖）

用法：
  npx tsx crawl-leetcode.ts [options] [slug ...]
  npm run crawl:leetcode -- [options] [slug ...]

范围选择（三选一；都不给且无 slug 时打印本帮助）：
  --all                  抓取 leetcode.com 全部公开题（跳过付费题）
  --from N --to N        按题号区间抓取（含端点，可只给一端）
  --limit N              本次最多抓取 N 道（可与 --all / --from/--to 组合）
  slug ...               只抓指定题目，如 two-sum 或完整题目链接

输出选项：
  --out DIR              输出目录（默认：leetcode/ 脚本所在目录）
  --no-cn                不抓取 leetcode.cn 中文题面 / 中文题解
  --no-solution          不抓取官方题解及题解代码
  --include-paid         包含付费题（仅保存元数据，题面不可见）
  --force, -f            强制重爬（覆盖已存在的题目目录）
  --dry-run              只列出将要抓取的题目，不发题目详情请求

网络选项：
  --concurrency N        并发请求数，1-8（默认 4）
  --delay MS             两次请求之间的最小间隔毫秒数（默认 150）
  --refresh-list         忽略 24 小时缓存，重新拉取题目列表
  --cookie STR           附带 leetcode.com 的 Cookie（也可用环境变量 LEETCODE_COOKIE），
                         用于解锁 Plus 专属官方题解
  --cookie-cn STR        附带 leetcode.cn 的 Cookie（环境变量 LEETCODE_CN_COOKIE）

其他：
  -h, --help             显示本帮助

输出结构（每题一个目录）：
  leetcode/0001-two-sum/
    problem.md            英文题面（YAML Front Matter：id/slug/title/difficulty/tags/tagSlugs/url/...）
    problem.zh-CN.md      中文题面（leetcode.cn 有中文版时）
    solution.md           英文官方题解（正文 Markdown，含各解法说明与代码）
    solution.zh-CN.md     中文官方题解
    solution.<ext>        英文官方题解代码，按语言确定后缀（.cpp/.java/.py/.go/.ts/...）
    solution.zh-CN.<ext>  中文官方题解代码，按语言确定后缀

说明：
  - 同一语言有多个解法时，solution.<ext> 取文章里最后一个解法（通常是最优解法），
    所有解法的代码都保留在 solution.md 中；
  - 断点续爬：已存在 problem.md 的题目默认跳过；失败的题目会在结束时汇总到
    .cache/failed.json，直接重跑即可补抓。`);
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  let opts: CliOptions;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${errorMessage(err)}\n`);
    printHelp();
    process.exitCode = 1;
    return;
  }
  if (opts.help) {
    printHelp();
    return;
  }
  if (!opts.slugs.length && !opts.all && opts.from === null && opts.to === null && opts.limit === null) {
    printHelp();
    return;
  }

  EN.cookie = opts.cookieEn;
  CN.cookie = opts.cookieCn;
  limiter = new Limiter(opts.concurrency, opts.delay);

  const cacheDir = path.join(opts.out, '.cache');

  // 1. 确定目标题目
  let targets: Target[];
  let paidSkipped = 0;
  if (opts.slugs.length) {
    targets = opts.slugs.map((slug) => ({ slug }));
    if (opts.limit !== null) targets = targets.slice(0, Math.max(0, opts.limit));
  } else {
    const list = await fetchProblemList(cacheDir, opts.refreshList);
    let items = list;
    if (opts.from !== null) items = items.filter((x) => Number(x.frontendQuestionId) >= opts.from!);
    if (opts.to !== null) items = items.filter((x) => Number(x.frontendQuestionId) <= opts.to!);
    if (!opts.includePaid) {
      const before = items.length;
      items = items.filter((x) => !x.paidOnly);
      paidSkipped = before - items.length;
    }
    items.sort((a, b) => Number(a.frontendQuestionId) - Number(b.frontendQuestionId));
    if (opts.limit !== null) items = items.slice(0, Math.max(0, opts.limit));
    targets = items.map((x) => ({ slug: x.titleSlug, frontendId: x.frontendQuestionId, title: x.title }));
  }

  if (!targets.length) {
    log('No problems selected.');
    return;
  }

  if (opts.dryRun) {
    log(`Dry run: ${targets.length} problem(s) selected${paidSkipped ? `, ${paidSkipped} paid-only skipped` : ''}`);
    for (const t of targets.slice(0, 30)) {
      const name = t.frontendId ? problemDirName(t.frontendId, t.slug) : t.slug;
      log(`  ${name}${t.title ? `  ${t.title}` : ''}`);
    }
    if (targets.length > 30) log(`  ... and ${targets.length - 30} more`);
    return;
  }

  // 2. 并发抓取
  const startedAt = Date.now();
  let done = 0;
  let okCount = 0;
  let skippedCount = 0;
  let paidCount = 0;
  const failures: Array<{ slug: string; id?: string; error: string }> = [];

  log(
    `Crawling ${targets.length} problem(s) -> ${opts.out} ` +
      `(concurrency=${opts.concurrency}, delay=${opts.delay}ms, cn=${opts.cn ? 'on' : 'off'}, solution=${opts.solution ? 'on' : 'off'})`
  );

  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = cursor++;
      if (idx >= targets.length) return;
      const target = targets[idx];
      try {
        const res = await crawlOne(target, opts);
        done++;
        if (res.status === 'ok') {
          okCount++;
          const sol = res.solApproaches
            ? `${res.solApproaches}x[${res.solLangs.join(',')}]`
            : res.solLocked
              ? 'locked'
              : '-';
          const cnSol = res.cnSolApproaches ? `${res.cnSolApproaches}x[${res.cnSolLangs.join(',')}]` : '-';
          log(
            `[${done}/${targets.length}] ${res.dirName} | cn:${res.cn ? 'Y' : '-'} | sol:${sol} | cn-sol:${cnSol} | ${res.ms}ms`
          );
        } else if (res.status === 'skipped') {
          skippedCount++;
          log(`[${done}/${targets.length}] ${res.dirName} | skipped (exists)`);
        } else {
          paidCount++;
          log(`[${done}/${targets.length}] ${res.dirName} | skipped (paid-only)`);
        }
      } catch (err) {
        done++;
        const msg = errorMessage(err);
        failures.push({ slug: target.slug, id: target.frontendId, error: msg });
        log(`[${done}/${targets.length}] FAIL ${target.slug}: ${msg}`);
      }
    }
  };

  const workers = Array.from({ length: Math.min(opts.concurrency, targets.length) }, () => worker());
  await Promise.all(workers);

  // 3. 汇总
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  const failedFile = path.join(cacheDir, 'failed.json');
  if (failures.length) {
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(failedFile, JSON.stringify(failures, null, 2), 'utf8');
  } else if (existsSync(failedFile)) {
    await fs.rm(failedFile, { force: true });
  }

  log('');
  log(
    `Done in ${elapsed}s: ${okCount} crawled, ${skippedCount} skipped (exists), ${paidCount} skipped (paid-only)` +
      `${paidSkipped ? `, ${paidSkipped} paid-only filtered` : ''}, ${failures.length} failed`
  );
  if (failures.length) {
    log(`Failed problems saved to ${failedFile}:`);
    for (const f of failures.slice(0, 20)) log(`  - ${f.slug}: ${f.error}`);
    if (failures.length > 20) log(`  ... and ${failures.length - 20} more`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`Fatal: ${errorMessage(err)}`);
  process.exitCode = 1;
});
