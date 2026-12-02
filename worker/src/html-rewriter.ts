import type { Env } from "./types.js";
import { escHtml, unescapeHtml } from "./html.js";

/** Max comments to query for the HTMLRewriter response when not paginating. */
const REWRITER_COMMENT_LIMIT = 200;

/** Query parameter that selects a comment page (1 = oldest). */
export const PAGE_PARAM = "comments_page";

interface CommentRow { author: string; body: string; created_at: string }

/** One page of a slug's approved comments, oldest first within the page. */
interface CommentPage {
  rows: CommentRow[];
  total: number;
  /** Present only when paginating. */
  page?: { current: number; count: number };
}

/** COMMENTS_PER_PAGE as a positive integer, or undefined when pagination is off. */
export function commentsPerPage(env: Env): number | undefined {
  const n = parseInt(env.COMMENTS_PER_PAGE ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Load approved comments for a slug. Without perPage: the newest
 * REWRITER_COMMENT_LIMIT, in chronological order (pre-pagination behaviour).
 * With perPage: pages are numbered from the oldest comment, so a page's URL
 * keeps showing the same comments as new ones arrive; a missing or
 * out-of-range page selects the newest page.
 */
async function loadCommentPage(
  env: Env,
  slug: string,
  perPage: number | undefined,
  requested: number | undefined,
): Promise<CommentPage> {
  if (perPage === undefined) {
    const { results } = await env.DB.prepare(
      "SELECT author, body, created_at FROM comments WHERE slug = ? AND status = 'approved' ORDER BY created_at DESC LIMIT ?",
    ).bind(slug, REWRITER_COMMENT_LIMIT).all<CommentRow>();
    const rows = (results ?? []).reverse();
    return { rows, total: rows.length };
  }

  const counted = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM comments WHERE slug = ? AND status = 'approved'",
  ).bind(slug).first<{ n: number }>();
  const total = counted?.n ?? 0;
  const count = Math.max(1, Math.ceil(total / perPage));
  const current = requested !== undefined && requested >= 1 && requested <= count ? requested : count;
  const { results } = await env.DB.prepare(
    "SELECT author, body, created_at FROM comments WHERE slug = ? AND status = 'approved' ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?",
  ).bind(slug, perPage, (current - 1) * perPage).all<CommentRow>();
  return { rows: results ?? [], total, page: { current, count } };
}

/** "← Older comments  Page 2 of 3  Newer comments →" (only the links that exist). */
function renderPageNav(page: { current: number; count: number }, anchor: string): string {
  if (page.count <= 1) return "";
  const href = (n: number) => `?${PAGE_PARAM}=${n}#${anchor}`;
  const parts: string[] = [];
  if (page.current > 1) parts.push(`<a href="${href(page.current - 1)}" rel="prev">\u2190 Older comments</a>`);
  parts.push(`<span aria-current="page">Page ${page.current} of ${page.count}</span>`);
  if (page.current < page.count) parts.push(`<a href="${href(page.current + 1)}" rel="next">Newer comments \u2192</a>`);
  // Inline layout: the page's baked stylesheet may predate pagination.
  return `<nav class="comment-pagination" aria-label="Comment pages" style="display:flex;gap:1rem;flex-wrap:wrap;align-items:center;margin:1rem 0">${parts.join(" ")}</nav>`;
}

/** Inner HTML for the comments section: heading, nav, comments, nav. */
function renderSection(data: CommentPage, timeZone: string, anchor: string): string {
  const heading = `<h2>${data.total} ${data.total === 1 ? "Comment" : "Comments"}</h2>`;
  const nav = data.page ? renderPageNav(data.page, anchor) : "";
  const comments = data.rows.map((c) => renderComment(c.author, c.body, c.created_at, timeZone));
  return [heading, nav, ...comments, nav].filter(Boolean).join("\n      ");
}

function requesterTimeZone(request: Request): string {
  return (request.cf as Record<string, unknown>)?.timezone as string || "UTC";
}

/** Replace the contents of #comments / #ziscus with the given HTML. */
function replaceSection(res: Response, html: string): Response {
  const handler = { element(el: Element) { el.setInnerContent(html, { html: true }); } };
  return new HTMLRewriter().on("#comments", handler).on("#ziscus", handler).transform(res);
}

/**
 * Render a single comment as HTML. Stored text is HTML-escaped (see html.ts);
 * `escHtml(unescapeHtml(...))` renders it exactly once, and stays safe even if
 * a row bypassed the storage invariant.
 */
function renderComment(author: string, body: string, createdAt: string, timeZone: string = "UTC"): string {
  const date = new Date(createdAt);
  const formatted = date.toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone,
  });

  return `<article class="comment">
        <header class="comment-header">
          <strong class="comment-author">${escHtml(unescapeHtml(author))}</strong>
          <time datetime="${createdAt}">${formatted}</time>
        </header>
        <p class="comment-body">${escHtml(unescapeHtml(body))}</p>
      </article>`;
}

/**
 * Serve the page with fresh comments injected via HTMLRewriter.
 * Fetches the static page from ASSETS, queries D1 for approved comments,
 * and rewrites the #comments section with up-to-date content.
 *
 * Falls back to a 303 redirect on any failure — the comment is already in D1.
 */
export async function serveWithFreshComments(
  slug: string,
  redirectUrl: string,
  request: Request,
  env: Env,
): Promise<Response> {
  if (!env.ASSETS) return redirect(redirectUrl);
  try {
    const pageUrl = new URL(
      redirectUrl.startsWith("/") ? redirectUrl : new URL(redirectUrl).pathname || "/",
      request.url,
    ).toString();

    // The commenter just posted, so show the newest page: it holds their comment.
    const [pageRes, data] = await Promise.all([
      env.ASSETS.fetch(new Request(pageUrl)),
      loadCommentPage(env, slug, commentsPerPage(env), undefined),
    ]);

    if (!pageRes.ok) {
      return redirect(redirectUrl);
    }

    if (data.total === 0) {
      return new Response(pageRes.body, {
        status: 200,
        headers: htmlHeaders(),
      });
    }

    const rewritten = replaceSection(pageRes, renderSection(data, requesterTimeZone(request), "comments"));

    return new Response(rewritten.body, {
      status: 200,
      headers: htmlHeaders(),
    });
  } catch {
    return redirect(redirectUrl);
  }
}

/** The slug from a ziscus form's hidden input (attribute order doesn't matter). */
export function slugFromHtml(html: string): string | undefined {
  for (const input of html.match(/<input\b[^>]*>/gi) ?? []) {
    if (!/\bname\s*=\s*["']slug["']/i.test(input)) continue;
    const value = input.match(/\bvalue\s*=\s*["']([a-z0-9-]+)["']/i)?.[1];
    if (value) return value;
  }
  return undefined;
}

/**
 * Paginate the comment section of a served HTML page (COMMENTS_PER_PAGE).
 *
 * The baked page lists every comment; this replaces the section with one
 * page read live from D1: the newest page by default, or ?comments_page=N.
 * The slug comes from the page's own comment form, so any page that embeds
 * a ziscus form works, whichever generator baked it. Pages without a form,
 * slugs without comments, and any failure serve the baked page unchanged.
 */
export async function paginateComments(res: Response, request: Request, env: Env): Promise<Response> {
  const perPage = commentsPerPage(env);
  if (perPage === undefined || !res.ok) return res;

  const html = await res.text();
  const baked = () => new Response(html, { status: res.status, statusText: res.statusText, headers: res.headers });
  const slug = slugFromHtml(html);
  if (!slug) return baked();

  try {
    const raw = new URL(request.url).searchParams.get(PAGE_PARAM);
    const requested = raw !== null && /^\d+$/.test(raw) ? parseInt(raw, 10) : undefined;
    const data = await loadCommentPage(env, slug, perPage, requested);
    if (data.total === 0) return baked();

    const anchor = /\bid\s*=\s*["']comments["']/i.test(html) ? "comments" : "ziscus";
    const headers = new Headers(res.headers);
    // The section is now live data: no shared caching, no stale validators.
    headers.set("Cache-Control", "no-store");
    headers.delete("ETag");
    headers.delete("Last-Modified");
    headers.delete("Content-Length");
    const rewritten = replaceSection(new Response(html, { headers }), renderSection(data, requesterTimeZone(request), anchor));
    return new Response(rewritten.body, { status: res.status, statusText: res.statusText, headers });
  } catch (err) {
    console.error(`[ziscus] comment pagination failed for "${slug}": ${err instanceof Error ? err.message : err}`);
    return baked();
  }
}

/**
 * Replace the comment form with a notice on pages whose slug is paused
 * (POST /admin/pause/:slug). Leaves the page untouched when nothing is paused.
 */
export async function hidePausedForms(res: Response, env: Env): Promise<Response> {
  const { results } = await env.DB.prepare(
    "SELECT key FROM meta WHERE key LIKE 'slug_paused:%'",
  ).all<{ key: string }>();
  if (!results || results.length === 0) return res;

  const pausedSlugs = new Set(results.map((r) => r.key.replace("slug_paused:", "")));
  let formIsPaused = false;
  const pausedMsg = '<p style="color: var(--color-muted, #888); font-style: italic; margin: 1rem 0;">Comments are paused on this page.</p>';
  const rewritten = new HTMLRewriter()
    .on(".comment-form input[name='slug']", {
      element(el) {
        const val = el.getAttribute("value") ?? "";
        formIsPaused = pausedSlugs.has(val);
        if (formIsPaused) el.remove();
      },
    })
    .on(".comment-form div, .comment-form button", {
      element(el) {
        if (formIsPaused) el.remove();
      },
    })
    .on(".comment-form", {
      element(el) {
        el.onEndTag((end) => {
          if (formIsPaused) end.before(pausedMsg, { html: true });
        });
      },
    })
    .transform(res);
  return new Response(rewritten.body, { status: res.status, headers: res.headers });
}

function redirect(url: string): Response {
  return new Response(null, {
    status: 303,
    headers: { Location: url },
  });
}

function htmlHeaders(): HeadersInit {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  };
}
