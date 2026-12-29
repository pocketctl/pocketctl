import MarkdownIt from 'markdown-it';
import { projectShareEvents, readable, type ShareEvent, type ShareItem } from './model.js';
import { readerIntegrity } from './reader.js';
import { feedStyles, shareStyles } from './styles.js';

export function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}
const md = new MarkdownIt({ html: false, linkify: false, breaks: true });
// A public share must not fetch remote images or resolve relative links against its bearer URL.
md.validateLink = href => /^https?:\/\//i.test(href);
md.renderer.rules.image = (tokens, index) => `<span class="image-placeholder">[图片：${escapeHtml(tokens[index].content || '未加载')}]</span>`;
md.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
  tokens[index].attrSet('rel', 'noreferrer noopener');
  tokens[index].attrSet('target', '_blank');
  return renderer.renderToken(tokens, index, options);
};
md.renderer.rules.table_open = () => '<div class="table-wrap" tabindex="0" role="region" aria-label="表格，可横向滚动"><table>';
md.renderer.rules.table_close = () => '</table></div>';
const safe = escapeHtml;
function time(value: string | Date | undefined, full = false): string {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  // State the timezone instead of implying local time.
  return date.toISOString().slice(full ? 0 : 11, 16).replace('T', ' ') + ' UTC';
}
function meta(row: ShareItem): string {
  return `<div class="message-meta"><strong>${safe(row.label)}</strong><time>${safe(time(row.time))}</time></div>`;
}
function itemBody(row: ShareItem): string {
  if (row.kind !== 'tool') return `<pre>${safe(row.text)}</pre>`;
  return `<p class="tool-owner">${safe(row.actor)}</p>${row.input !== undefined ? `<h3>输入</h3><pre>${safe(readable(row.input))}</pre>` : '<p class="subtle">本段没有调用输入。</p>'}${row.output !== undefined ? `<h3>输出</h3><pre>${safe(row.output)}</pre>` : '<p class="subtle">本段没有调用结果。</p>'}${row.incomplete ? '<p class="incomplete">本段输出尚不完整。</p>' : ''}`;
}
function expandable(css: string, key: string, summary: string, body: () => string, lazy: boolean): string {
  return `<details class="${css}"${lazy ? ` data-detail="${safe(key)}"` : ''}><summary>${summary}</summary>${lazy ? '<div class="lazy" aria-live="polite"></div>' : body()}</details>`;
}
function renderItem(row: ShareItem, lazy: boolean): string {
  if (row.kind === 'user') return `<article class="user-message">${meta(row)}<div class="user-text">${safe(row.text)}</div></article>`;
  if (row.kind === 'agent') return `<article class="agent-message">${meta(row)}${row.continuation ? '<p class="subtle">接上段</p>' : ''}<div class="prose">${md.render(row.text)}</div>${row.incomplete ? '<p class="incomplete">本次读取的回复尚不完整；已保留可确认的内容。</p>' : ''}</article>`;
  if (row.kind === 'notice') return `<aside class="warning">${meta(row)}<p>${safe(row.text)}</p></aside>`;
  const summary = row.kind === 'tool'
    ? `<strong>${safe(row.label)}</strong><span class="tool-status${row.failed ? ' failed' : ''}">${safe(row.status || '')}</span>`
    : `${safe(row.label)} <span class="tool-owner">${safe(row.actor)}</span>`;
  return expandable('step', 'item-' + row.records[0].id, summary, () => itemBody(row), lazy);
}
function renderItems(items: ShareItem[], lazy: boolean): string {
  const result: string[] = [];
  for (let index = 0; index < items.length;) {
    if (items[index].kind !== 'tool' && items[index].kind !== 'detail') { result.push(renderItem(items[index++], lazy)); continue; }
    const group: ShareItem[] = [];
    while (index < items.length && (items[index].kind === 'tool' || items[index].kind === 'detail')) group.push(items[index++]);
    const tools = group.filter(row => row.kind === 'tool');
    const failed = tools.some(row => row.failed);
    const count = tools.length;
    const title = count ? `${count} 项工具操作${group.length > count ? ` · ${group.length - count} 条其他记录` : ''}` : `${group.length} 条过程记录`;
    result.push(`<details class="process"><summary><span class="process-title">${title}</span><span class="process-status${failed ? ' failed' : ''}">${failed ? '包含失败记录' : '展开查看'}</span></summary><div class="process-body">${group.map(item => renderItem(item, lazy)).join('')}</div></details>`);
  }
  return result.join('\n');
}
function document(body: string, interactive = false): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>共享会话 · PocketCtl</title><style>${shareStyles}${feedStyles}</style>${interactive ? `<script defer src="/share/session/reader.js" integrity="${readerIntegrity}"></script>` : ''}</head><body class="app"><div class="viewport"><header class="site-header"><a class="brand" href="#top">pocketctl</a><div class="header-actions"><span class="readonly">只读分享</span><details class="appearance"><summary>外观</summary><fieldset><legend>页面主题</legend><label><input type="radio" name="theme" id="theme-auto" checked>跟随系统</label><label><input type="radio" name="theme" id="theme-light">浅色</label><label><input type="radio" name="theme" id="theme-dark">深色</label></fieldset></details></div></header><main id="top">${body}</main><footer class="site-footer">通过 PocketCtl 分享 <span>·</span> 只读会话</footer></div></body></html>`;
}
export function ownerPage() {
  return document(`<section class="empty-state" id="owner-check"><h2>本人查看</h2>
    <p role="status">请用创建链接的 PocketCtl 账号登录，登录后返回此页刷新。</p>
    <a href="/app/" rel="noopener noreferrer" target="_blank">前往登录</a> · <a href="">刷新</a></section>`, true);
}
export function unavailablePage(): string {
  return document('<section class="empty-state"><h1>分享链接不可用</h1><p>链接可能已过期、被修改，或对应会话已不可访问。</p><p class="subtle">请联系分享者获取新的链接。</p></section>');
}
export function retryPage(): string {
  return document('<section class="empty-state"><h1>会话暂时无法加载</h1><p>请稍后重试。</p><a href="?">重新加载</a></section>');
}

interface FeedOptions {
  publicView?: boolean;
  cursor?: string;
  next?: string;
  continuation?: boolean;
  readAt?: Date;
  expiresAt?: Date;
  settings?: {title:string;access:string;count:number;redacted:boolean};
}

function rawBody(records: ShareEvent[]): string {
  return `<pre>${safe(readable(records))}</pre>`;
}

// Resolve only public, projected records. A detail key never drives a separate
// unscoped event lookup and cannot retrieve a filtered document event.
export function shareDetail(events: ShareEvent[], key: string, continuation: boolean): string | undefined {
  for (const turn of projectShareEvents(events, continuation)) {
    if ('raw-' + turn.records[0].id === key) return rawBody(turn.records);
    for (const row of turn.items) {
      if ((row.kind === 'tool' || row.kind === 'detail') && 'item-' + row.records[0].id === key) return itemBody(row);
    }
  }
}

export function shareFragment(events: ShareEvent[], options: FeedOptions): string {
  const turns = projectShareEvents(events, options.continuation);
  const lazy = !!options.cursor;
  const sections = turns.map(turn => {
    const label = turn.items.some(item => item.kind === 'user') ? '对话' : '会话记录';
    const raw = options.publicView ? '' : expandable('raw', 'raw-' + turn.records[0].id,
      `查看原始记录（${turn.records.length}）`, () => rawBody(turn.records), lazy);
    return `<section class="turn" aria-label="${label}"><div class="turn-marker">${label}</div>${renderItems(turn.items, lazy)}${raw}</section>`;
  }).join('');
  const content = options.publicView ? sections.replace(/<\/?a(?:\s[^>]*)?>/gi,'') : sections;
  return `<div class="feed-page" data-cursor="${safe(options.cursor || '')}" data-next="${safe(options.next || '')}">${content}</div>`;
}

export function shareViewerPage(events: ShareEvent[], options: FeedOptions = {}): string {
  const config = options.settings;
  const intro = `<section class="intro"><div class="eyebrow">共享会话</div><h1>${safe(config?.title ?? '共享会话')}</h1>
    <p class="description">${config ? `${config.access==='self'?'本人查看':'所有人查看'} · ${config.count} 轮 · ${config.redacted?'已脱敏':'未脱敏'}` : '按对话顺序阅读，执行过程可展开查看。'}</p>
    <div class="metadata"><span>读取于 ${safe(time(options.readAt ?? new Date(), true))}</span></div>
    <div class="expiry"><span class="dot"></span>临时链接${options.expiresAt ? ' · ' + safe(time(options.expiresAt, true)) + ' 到期' : ''}<span class="expiry-note">${config ? '仅含创建时选定的内容' : '内容截至本次打开时'}</span></div></section>`;
  const fragment = shareFragment(events, options);
  if (!options.next && !fragment.includes('<section')) {
    return document(intro + '<section class="empty-state"><h2>暂无可显示的会话内容</h2><p>本次打开时没有可供阅读的消息。</p></section>');
  }
  return document(intro + `<nav class="reading-nav" aria-label="阅读导航"><span>会话内容</span><span class="subtle">${options.publicView ? '仅显示对话正文' : '执行过程按需展开'}</span></nav>
    <button id="older" hidden>加载更早的内容</button>
    <div id="feed">${fragment}</div>
    <footer class="end"><span id="progress" role="status">${options.next ? '向下滚动继续阅读' : '已读至本次记录末尾'}</span>
      <button id="more"${options.next ? '' : ' hidden'}>加载更多</button><a href="#top">回到顶部 ↑</a></footer>
    ${options.cursor ? '<noscript>请启用 JavaScript 以继续阅读和展开详情。</noscript>' : ''}`, !!options.cursor);
}
