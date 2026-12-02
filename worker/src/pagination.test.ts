/**
 * Comment pagination on Worker-served pages (COMMENTS_PER_PAGE).
 * Runs the real Worker fetch against the fixture site (test/site, slug
 * "landing") and a real D1, with per-test env overrides.
 */
import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import worker from "./index.js";
import { slugFromHtml } from "./html-rewriter.js";
import type { Env } from "./types.js";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS comments (
    id TEXT PRIMARY KEY, slug TEXT NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', ip_hash TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')), approved_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
];

/** Insert n approved comments on "landing", c1 oldest … cn newest. */
async function seed(n: number, status = "approved") {
  for (let i = 1; i <= n; i++) {
    const at = `2026-01-${String(i).padStart(2, "0")}T12:00:00Z`;
    await env.DB.prepare(
      "INSERT INTO comments (id, slug, author, body, status, created_at) VALUES (?, 'landing', ?, ?, ?, ?)",
    ).bind(`c${i}-${status}`, `Author${i}`, `Body number ${i}.`, status, at).run();
  }
}

function withEnv(extra: Partial<Record<keyof Env, string>>): Env {
  return { ...(env as unknown as Env), ...extra } as Env;
}

async function get(path: string, e: Env, init: RequestInit = {}) {
  const res = await worker.fetch(new Request(`https://ziscus.com${path}`, init), e);
  return { res, html: await res.text() };
}

/** Authors in page order, from the rendered section. */
function authors(html: string): string[] {
  return [...html.matchAll(/class="comment-author">([^<]+)</g)].map((m) => m[1]!);
}

describe("comment pagination", () => {
  beforeEach(async () => {
    for (const s of SCHEMA) await env.DB.prepare(s).run();
    await env.DB.prepare("DELETE FROM comments").run();
    await env.DB.prepare("DELETE FROM meta").run();
  });

  it("serves the newest page by default, oldest first within it", async () => {
    await seed(7);
    const { res, html } = await get("/", withEnv({ COMMENTS_PER_PAGE: "3" }));
    expect(res.status).toBe(200);
    expect(authors(html)).toEqual(["Author7"]); // pages: 1-3, 4-6, 7
    expect(html).toContain("<h2>7 Comments</h2>");
    expect(html).toContain("Page 3 of 3");
    expect(html).toContain('href="?comments_page=2#comments" rel="prev"');
    expect(html).not.toContain('rel="next"');
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("serves an older page with links both ways", async () => {
    await seed(7);
    const { html } = await get("/?comments_page=2", withEnv({ COMMENTS_PER_PAGE: "3" }));
    expect(authors(html)).toEqual(["Author4", "Author5", "Author6"]);
    expect(html).toContain("Page 2 of 3");
    expect(html).toContain('href="?comments_page=1#comments" rel="prev"');
    expect(html).toContain('href="?comments_page=3#comments" rel="next"');
  });

  it("keeps page numbers stable as new comments arrive", async () => {
    await seed(4);
    const e = withEnv({ COMMENTS_PER_PAGE: "3" });
    expect(authors((await get("/?comments_page=1", e)).html)).toEqual(["Author1", "Author2", "Author3"]);
    await env.DB.prepare(
      "INSERT INTO comments (id, slug, author, body, status, created_at) VALUES ('new', 'landing', 'Newest', 'hi there', 'approved', '2026-02-01T00:00:00Z')",
    ).run();
    expect(authors((await get("/?comments_page=1", e)).html)).toEqual(["Author1", "Author2", "Author3"]);
    expect(authors((await get("/", e)).html)).toEqual(["Author4", "Newest"]);
  });

  it.each(["0", "99", "-1", "abc", "2.5", ""])("treats comments_page=%s as the newest page", async (p) => {
    await seed(5);
    const { html } = await get(`/?comments_page=${p}`, withEnv({ COMMENTS_PER_PAGE: "2" }));
    expect(authors(html)).toEqual(["Author5"]);
    expect(html).toContain("Page 3 of 3");
  });

  it("shows no nav when everything fits on one page", async () => {
    await seed(2);
    const { html } = await get("/", withEnv({ COMMENTS_PER_PAGE: "5" }));
    expect(authors(html)).toEqual(["Author1", "Author2"]);
    expect(html).not.toContain("comment-pagination");
  });

  it("counts and shows only approved comments", async () => {
    await seed(3);
    await seed(4, "spam");
    await seed(2, "pending");
    const { html } = await get("/", withEnv({ COMMENTS_PER_PAGE: "10" }));
    expect(html).toContain("<h2>3 Comments</h2>");
    expect(authors(html)).toEqual(["Author1", "Author2", "Author3"]);
  });

  it("escapes stored comment text exactly once", async () => {
    await env.DB.prepare(
      "INSERT INTO comments (id, slug, author, body, status) VALUES ('x', 'landing', 'bobby &quot;tables&quot;', '&lt;script&gt;alert(1)&lt;/script&gt;', 'approved')",
    ).run();
    const { html } = await get("/", withEnv({ COMMENTS_PER_PAGE: "5" }));
    expect(html).toContain("bobby &quot;tables&quot;");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("&amp;quot;");
  });

  it("serves the baked page untouched when COMMENTS_PER_PAGE is unset", async () => {
    await seed(7);
    const e = withEnv({});
    delete (e as unknown as Record<string, unknown>).COMMENTS_PER_PAGE;
    const { html } = await get("/", e);
    expect(html).toContain('<section id="comments" class="comments-section"><h2>Comments</h2></section>');
  });

  it("serves the baked page untouched when the slug has no comments", async () => {
    const { html } = await get("/", withEnv({ COMMENTS_PER_PAGE: "3" }));
    expect(html).toContain('<section id="comments" class="comments-section"><h2>Comments</h2></section>');
  });

  it("still hides the form on a paused slug", async () => {
    await seed(4);
    await env.DB.prepare("INSERT INTO meta (key, value) VALUES ('slug_paused:landing', '1')").run();
    const { html } = await get("/", withEnv({ COMMENTS_PER_PAGE: "3" }));
    expect(authors(html)).toEqual(["Author4"]);
    expect(html).toContain("Comments are paused on this page.");
    expect(html).not.toContain('name="author"');
  });

  it("flash preview shows the newest page, which holds the new comment", async () => {
    await seed(7);
    const { html } = await get("/", withEnv({ COMMENTS_PER_PAGE: "3" }), {
      headers: { Cookie: "ziscus_posted=landing" },
    });
    expect(authors(html)).toEqual(["Author7"]);
    expect(html).toContain("Page 3 of 3");
  });
});

describe("slugFromHtml", () => {
  it.each([
    ['<input type="hidden" name="slug" value="landing">', "landing"],
    ["<input value='my-post' name='slug' type='hidden'>", "my-post"],
    ['<input name="author"><input type="hidden" name="slug" value="a-1">', "a-1"],
  ])("finds the slug in %s", (html, slug) => {
    expect(slugFromHtml(html)).toBe(slug);
  });

  it.each([
    "<p>no form</p>",
    '<input name="slug" value="Bad Slug!">',
    '<input name="slugger" value="x">',
  ])("returns undefined for %s", (html) => {
    expect(slugFromHtml(html)).toBeUndefined();
  });
});
