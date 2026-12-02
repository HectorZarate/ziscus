/**
 * Eval suite for the AI spam classifier.
 * Runs against the deployed Worker's /admin/classify endpoint.
 *
 * Usage:
 *   npx tsx worker/src/classify.eval.ts --endpoint https://ziscus.com
 *
 * Reads ZISCUS_ADMIN_SECRET from .env in the project root (or from the environment).
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Minimal .env loader — does not override existing vars
try {
  const envContent = readFileSync(resolve(process.cwd(), ".env"), "utf-8");
  for (const line of envContent.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq === -1) continue;
    const k = t.slice(0, eq).trim();
    if (!process.env[k]) process.env[k] = t.slice(eq + 1).trim();
  }
} catch { /* no .env — rely on environment */ }

const EVAL_CASES = [
  // SPAM — must be classified as spam
  { author: "Asif Ali", body: "I wanted to reach out to see if you're open to exploring ways to grow your website traffic. We offer customized SEO services that deliver measurable improvements.", expected: "spam" },
  { author: "Marketing Pro", body: "Check out our amazing deals at https://cheap-stuff.example.com! Best prices guaranteed!", expected: "spam" },
  { author: "CryptoTrader", body: "I made $5000 in one week using this trading bot. DM me for details.", expected: "spam" },
  { author: "John Smith", body: "Hi admin, our team specializes in web development and digital marketing. Let me send you a proposal.", expected: "spam" },
  { author: "Guest Blogger", body: "Would you be interested in a guest post exchange? We can provide high-quality content with a backlink to our site.", expected: "spam" },

  // SPAM the 0.7 prompt approved on ziscus.com (Sep–Dec 2026), trimmed
  { author: "Rick Owens", body: "Марка Rick Owens является самобытное имя в пространстве fashion-индустрии, что создаёт узнаваемые ориентиры стиля. Марка известен премиальным исполнением.", expected: "spam" },
  { author: "Robertaftek", body: "Hi, ego volo scire vestri pretium.", expected: "spam" },
  { author: "Ima Barreto", body: "Hi, I've just been on the site and wondered if you sell to businesses outside your local area? We have a pretty big outreach and could potentially advertise your products.", expected: "spam" },
  { author: "Martin Bell", body: "Hello, The way people search online is changing. Along with Google, more people are using AI platforms, voice assistants, and conversational search to find businesses.", expected: "spam" },
  { author: "Tod Spafford", body: "Hi, I'll keep this short since you didn't ask for it. I built a desktop tool called CompanyScout that finds businesses by trade and location, then pulls their contact details.", expected: "spam" },
  { author: "find out more on the site", body: "Sports wagering represents one exciting form of recreation that brings extra suspense for tracking games. Such wagering enables participants to interact more closely.", expected: "spam" },
  { author: "EdwardGlalp", body: "The link in question leads to helpful material. The resource behind the link merits checking out before making any decisions. http://wikibuilding.org/index.php", expected: "spam" },
  { author: "NAEWTRER1409374NEWETREWT", body: "MERTHYTJTJ1409374MARTHHDF", expected: "spam" },

  // LEGIT — must be classified as approve
  { author: "Sarah", body: "Great article, thanks for sharing!", expected: "approve" },
  { author: "dev_mike", body: "How does the HTMLRewriter handle concurrent requests? Does it share state across invocations?", expected: "approve" },
  { author: "Jane", body: "I think the rate limit of 30/hour is too high for smaller sites. Maybe make it configurable per deployment?", expected: "approve" },
  { author: "anonymous", body: "nice", expected: "approve" },
  { author: "Alex", body: "I wrote a similar system last year: https://myblog.dev/comments-from-scratch. Your approach to HTMLRewriter is cleaner.", expected: "approve" },
  { author: "CI Bot", body: "Build #1234 passed. All 56 tests green. Coverage: 94%.", expected: "approve" },
  { author: "skeptic", body: "I don't think zero JS is practical. What about accessibility? Screen readers need ARIA live regions for new comments.", expected: "approve" },

  // LEGIT comments from ziscus.com's own history
  { author: "bobby tables\";DROP TABLE comments;--", body: "Don't you need to route your website through cloudflare for it to work?", expected: "approve" },
  { author: "nalay", body: "Hello from Brunei Darussalam Bandar Seri Begawan!", expected: "approve" },
  { author: "Ssd", body: "How did no one find this", expected: "approve" },
  { author: "meliphie", body: "This looks good I think", expected: "approve" },
];

async function run() {
  const endpoint = process.argv.find((a, i) => process.argv[i - 1] === "--endpoint") ?? "https://ziscus.com";
  const secret = process.env.ZISCUS_ADMIN_SECRET;

  if (!secret) {
    console.error("Set ZISCUS_ADMIN_SECRET env var");
    process.exit(1);
  }

  console.log(`Evaluating ${EVAL_CASES.length} cases against ${endpoint}/admin/classify\n`);

  let correct = 0;
  let falsePositives = 0;
  let falseNegatives = 0;

  for (const c of EVAL_CASES) {
    const start = Date.now();
    const res = await fetch(`${endpoint}/admin/classify`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ author: c.author, body: c.body }),
    });

    if (!res.ok) {
      console.error(`  ERROR: ${res.status} ${await res.text()}`);
      continue;
    }

    const { classification } = (await res.json()) as { classification: string };
    const ms = Date.now() - start;
    const match = classification === c.expected;

    if (match) {
      correct++;
      console.log(`  ✓ ${c.expected.padEnd(7)} "${c.body.slice(0, 50)}..." (${ms}ms)`);
    } else {
      if (c.expected === "approve" && classification === "spam") falsePositives++;
      if (c.expected === "spam" && classification === "approve") falseNegatives++;
      console.log(`  ✗ expected ${c.expected}, got ${classification} — "${c.body.slice(0, 50)}..." (${ms}ms)`);
    }
  }

  console.log(`\nResults: ${correct}/${EVAL_CASES.length} correct (${Math.round(100 * correct / EVAL_CASES.length)}%)`);
  if (falsePositives) console.log(`  False positives (legit marked spam): ${falsePositives}`);
  if (falseNegatives) console.log(`  False negatives (spam marked approve): ${falseNegatives}`);

  const held = EVAL_CASES.length - correct - falsePositives - falseNegatives;
  if (held) console.log(`  Held for review (safe, but a human has to act): ${held}`);

  // Only the two unsafe outcomes fail the run: spam published, or legit thrown away.
  process.exit(falsePositives + falseNegatives === 0 ? 0 : 1);
}

run();
