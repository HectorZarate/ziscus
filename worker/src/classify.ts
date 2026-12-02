import type { Env } from "./types.js";

export type Classification = "approve" | "spam" | "review";

export const CLASSIFIER_MODEL = "@cf/meta/llama-3.1-8b-instruct-fast";
const MAX_BODY_CHARS = 500;
const AI_TIMEOUT_MS = 3000;

/**
 * The verdict is authoritative ("approve" publishes immediately), so the
 * prompt is written to fail towards "review": a held legitimate comment costs
 * a click in the dashboard, a published spam comment is public. Until 0.8.0 it
 * said "when in doubt, approve", and an 8B model approved Russian SEO
 * articles, multilingual "what's your price?" probes and cold outreach.
 */
const SYSTEM_PROMPT = `You moderate comments posted on a website. Classify each comment as approve, spam, or review.

spam: anything that is not a genuine reader responding to the page. This includes:
- advertising or promoting a product, service, brand, shop, casino, betting, crypto exchange, adult content, or giveaway
- cold outreach to the site owner: SEO, web design, marketing, B2B data or leads, followers, "I visited your website", "I wanted to know your price"
- SEO filler: a generic article or praise about a topic unrelated to the page
- link drops: a comment that is mostly a URL, or exists to point at a URL
- gibberish, keyboard mashing, or random strings

approve: a genuine reader. Questions, feedback, criticism, bug reports, short reactions ("nice", "thanks", "+1"), and test posts.

review: you are not sure. When unsure, answer review, never approve.

Respond with one word only: approve, spam, or review.`;

export async function classifyComment(
  author: string,
  body: string,
  env: Env,
): Promise<Classification> {
  if (!env.AI_MOD) return "approve";

  const safeAuthor = author.slice(0, 100).replace(/[<>]/g, "");
  const safeBody = body.slice(0, MAX_BODY_CHARS).replace(/[<>]/g, "");

  try {
    const result = await Promise.race([
      (env.AI_MOD.run as Function)(CLASSIFIER_MODEL, {
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: `Author: ${safeAuthor}\nComment: ${safeBody}` },
        ],
        max_tokens: 5,
        temperature: 0,
        stream: false,
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("AI timeout")), AI_TIMEOUT_MS),
      ),
    ]);

    const response = (result as { response: string }).response
      .trim()
      .toLowerCase();

    if (response.startsWith("spam")) return "spam";
    if (response.startsWith("approve")) return "approve";
    if (response.startsWith("review")) return "review";

    console.error(`[ziscus] Unexpected AI response: "${response}"`);
    return "review";
  } catch (err) {
    console.error(`[ziscus] AI classification failed: ${err instanceof Error ? err.message : err}`);
    return "review";
  }
}
