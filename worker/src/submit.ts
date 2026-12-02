import type { Env } from "./types.js";
import { checkRateLimit } from "./rate-limit.js";
import { triggerRebuild } from "./debounce.js";
import { classifyComment, CLASSIFIER_MODEL } from "./classify.js";
import { logModAction } from "./mod-log.js";
import { structuralFilter } from "./structural-filter.js";
import { contentPolicy } from "./content-policy.js";
import { escHtml } from "./html.js";

/** Resolve runtime limit from env, falling back to the provided default. */
function limit(envValue: string | undefined, defaultValue: number): number {
  if (envValue === undefined || envValue === "") return defaultValue;
  const parsed = parseInt(envValue, 10);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

/** Hash an IP address for privacy-preserving rate limiting */
async function hashIp(ip: string): Promise<string> {
  const data = new TextEncoder().encode(ip);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
}

/**
 * Resolve a post-submit redirect target safely.
 *
 * Accepts:
 *   - path-relative URLs ("/foo/bar") — but rejects "//x" and "/\x" which
 *     browsers can resolve to absolute origins
 *   - absolute URLs whose hostname matches an entry in ALLOWED_ORIGINS
 *     (exact host or `*.<host>` subdomain)
 *
 * Anything else (other origins, javascript:, data:, file:, malformed) falls
 * back to "/" so a forged `redirect` form field cannot weaponize the response
 * into an open redirect.
 */
export function safeRedirect(candidate: string, allowedHosts: string[]): string {
  if (!candidate) return "/";
  // Path-relative — first char must be "/" and second char must NOT be "/" or "\"
  if (candidate.startsWith("/") && candidate[1] !== "/" && candidate[1] !== "\\") {
    return candidate;
  }
  // Absolute URL: must parse, must be http(s), must match an allowed host
  try {
    const u = new URL(candidate);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "/";
    const host = u.hostname.toLowerCase();
    if (
      allowedHosts.some(
        (h) => host === h.toLowerCase() || host.endsWith("." + h.toLowerCase()),
      )
    ) {
      return candidate;
    }
  } catch {
    // not a parseable URL — fall through
  }
  return "/";
}

export async function handleSubmit(
  request: Request,
  env: Env,
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  // Resolve runtime-configurable limits (env vars override hardcoded defaults).
  const maxBodyLength = limit(env.MAX_BODY_LENGTH, 10000);
  const minBodyLength = limit(env.MIN_BODY_LENGTH, 2);
  const maxAuthorLength = limit(env.MAX_AUTHOR_LENGTH, 100);
  const maxUrlsInBody = limit(env.MAX_URLS_IN_BODY, 3);
  const maxSlugLength = limit(env.MAX_SLUG_LENGTH, 255);
  const spamStrikes = limit(env.SPAM_STRIKES, 2);

  // Mode check
  const modeRow = await env.DB.prepare("SELECT value FROM meta WHERE key = 'comments_mode'").first<{ value: string }>();
  const mode = modeRow?.value ?? "on";
  if (mode === "off") {
    return new Response("Comments are disabled", { status: 403 });
  }

  const formData = await request.formData();
  const slug = formData.get("slug")?.toString().trim() ?? "";
  const author = formData.get("author")?.toString().trim() ?? "";
  const body = formData.get("body")?.toString().trim() ?? "";
  const redirectUrl = formData.get("redirect")?.toString().trim() ?? "";

  // CSRF protection: reject if Origin doesn't match any allowed origin.
  // When ALLOWED_ORIGINS is configured, an empty/missing origin is always rejected —
  // it could indicate a CSRF attack via data: URIs, server-side redirects, or stripped
  // headers. Empty origins are only permitted in dev mode (ALLOWED_ORIGINS not set).
  const origin = request.headers.get("Origin") ?? request.headers.get("Referer") ?? "";
  const allowedHosts = (env.ALLOWED_ORIGINS ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  const originHost = origin ? new URL(origin).hostname.toLowerCase() : "";
  if (allowedHosts.length > 0) {
    if (!originHost || !allowedHosts.some((h) => originHost === h.toLowerCase() || originHost.endsWith("." + h.toLowerCase()))) {
      return new Response("Invalid origin", { status: 403 });
    }
  }

  // Per-slug pause check (after CSRF so a forged request can't even probe pause state)
  if (slug) {
    const slugPaused = await env.DB.prepare("SELECT 1 FROM meta WHERE key = ?").bind(`slug_paused:${slug}`).first();
    if (slugPaused) {
      const candidate = redirectUrl || request.headers.get("Referer") || "/";
      const destination = safeRedirect(candidate, allowedHosts);
      return new Response(null, { status: 303, headers: { Location: destination } });
    }
  }

  // Validate required fields
  if (!slug) return new Response("Missing slug", { status: 400 });
  if (!author) return new Response("Missing author", { status: 400 });
  if (!body) return new Response("Missing body", { status: 400 });

  // Slug validation
  if (slug.length > maxSlugLength) return new Response("Slug too long", { status: 400 });
  if (!/^[a-z0-9-]+$/.test(slug)) return new Response("Invalid slug format", { status: 400 });

  // Length limits
  if (author.length > maxAuthorLength)
    return new Response("Author name too long", { status: 400 });
  if (body.length > maxBodyLength)
    return new Response("Comment too long", { status: 400 });
  if (body.length < minBodyLength)
    return new Response("Comment too short", { status: 400 });

  // Body heuristics — reject > maxUrlsInBody URLs
  const urlCount = (body.match(/https?:\/\//g) ?? []).length;
  if (urlCount > maxUrlsInBody)
    return new Response("Too many URLs", { status: 400 });

  // Layer 0: structural / malicious payload filter
  const filter = structuralFilter(author, body);
  if (filter.blocked) {
    return new Response(filter.reason, { status: 400 });
  }

  // Rate limiting
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const ipHash = await hashIp(ip);
  const maxPerHour = env.RATE_LIMIT ? parseInt(env.RATE_LIMIT, 10) : 30;
  const { allowed } = await checkRateLimit(env.DB, ipHash, maxPerHour);
  if (!allowed) {
    return new Response("Rate limited. Try again later.", { status: 429 });
  }

  // Ban check
  const banned = await env.DB.prepare("SELECT 1 FROM banned_ips WHERE ip_hash = ?").bind(ipHash).first();
  if (banned) {
    return new Response("Forbidden", { status: 403 });
  }

  // Layer 1: deterministic content policy. Runs after rate limiting so a
  // blocked sender still spends their quota (and can't flood the mod log).
  const policy = contentPolicy(author, body, {
    requireEnglish: env.REQUIRE_ENGLISH === "on",
    holdLinks: env.HOLD_LINKS !== "off",
    siteHosts: allowedHosts,
  });
  if (policy.action === "block") {
    await logModAction(env.DB, "policy_block", "system", { slug, reason: policy.reason });
    return new Response(policy.reason, { status: 400 });
  }

  // Repeat offenders: an IP with spamStrikes or more spam verdicts goes
  // straight to spam without asking the model. Spammers rotate wording, not
  // addresses. "unknown" (no CF-Connecting-IP, i.e. not behind Cloudflare)
  // is shared by every such request, so it never accumulates strikes.
  let repeatOffender = false;
  if (spamStrikes > 0 && ip !== "unknown") {
    const prior = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM comments WHERE ip_hash = ? AND status = 'spam'",
    ).bind(ipHash).first<{ n: number }>();
    repeatOffender = (prior?.n ?? 0) >= spamStrikes;
  }

  // Layer 2: AI spam classification. Skipped when paused (pause means review
  // everything) and for repeat offenders (already decided).
  const runAi = mode !== "paused" && !repeatOffender;
  const classifyStart = Date.now();
  const classification = runAi ? await classifyComment(author, body, env) : "approve" as const;
  const classifyMs = Date.now() - classifyStart;

  // Escape and insert
  const safeAuthor = escHtml(author);
  const safeBody = escHtml(body);

  // Status resolution, first match wins:
  //   repeat offender → spam
  //   paused mode → pending
  //   AI_MOD bound → approve → approved, spam → spam, review → pending
  //   no AI → MODERATION "on" → pending, "off" → approved
  // A policy hold then caps the result at pending: it can still become spam,
  // never approved.
  let status: string;
  if (repeatOffender) {
    status = "spam";
  } else if (mode === "paused") {
    status = "pending";
  } else if (env.AI_MOD) {
    // AI is the moderator — its verdict is authoritative
    status = classification === "spam" ? "spam"
      : classification === "approve" ? "approved"
      : "pending"; // "review" or any unexpected value → pending
  } else {
    // No AI — fall back to MODERATION setting
    status = env.MODERATION === "on" ? "pending" : "approved";
  }
  if (policy.action === "hold" && status === "approved") status = "pending";

  // Content-based dedup: skip insert if same (slug, ip_hash, body) exists within 5 minutes
  const existing = await env.DB.prepare(
    "SELECT id FROM comments WHERE slug = ? AND ip_hash = ? AND body = ? AND created_at > strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 minutes')",
  ).bind(slug, ipHash, safeBody).first();

  // Generate ID so we can reference it in the mod log
  const commentId = Array.from(crypto.getRandomValues(new Uint8Array(8)))
    .map((b) => b.toString(16).padStart(2, "0")).join("");

  if (!existing) {
    await env.DB.prepare(
      "INSERT INTO comments (id, slug, author, body, status, ip_hash) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind(commentId, slug, safeAuthor, safeBody, status, ipHash)
      .run();

    // Log every automated decision, so the dashboard shows why a comment
    // landed where it did.
    if (repeatOffender) {
      await logModAction(env.DB, "policy_spam", "system", {
        commentId, slug, reason: `repeat offender (${spamStrikes}+ prior spam from this IP)`,
      });
    }
    if (env.AI_MOD && runAi) {
      await logModAction(env.DB, `ai_${classification}`, "ai", {
        commentId, slug,
        metadata: { model: CLASSIFIER_MODEL, latency_ms: classifyMs },
      });
    }
    if (policy.action === "hold" && status === "pending") {
      await logModAction(env.DB, "policy_hold", "system", { commentId, slug, reason: policy.reason });
    }

    // Trigger debounced rebuild if auto-approved
    if (status === "approved") {
      await triggerRebuild(env.DB, env, slug);
    }
  }

  const candidate = redirectUrl || request.headers.get("Referer") || "/";
  const destination = safeRedirect(candidate, allowedHosts);

  // PRG: always redirect with 303. Set a flash cookie so the GET handler
  // serves fresh comments via HTMLRewriter (commenter sees their comment instantly).
  const headers = new Headers({ Location: destination });
  if (status === "approved" || status === "spam") {
    headers.set(
      "Set-Cookie",
      `ziscus_posted=${slug}; Max-Age=120; Path=/; SameSite=Lax; Secure; HttpOnly`,
    );
  }
  return new Response(null, { status: 303, headers });
}
