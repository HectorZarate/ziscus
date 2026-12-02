/**
 * Content policy tests. The spam fixtures are real comments that reached
 * ziscus.com's approved list in 2026 (trimmed), which is why this layer exists.
 */
import { describe, it, expect } from "vitest";
import { contentPolicy, isLikelyEnglish, isMostlyLatin, type PolicyOptions } from "./content-policy.js";

const STRICT: PolicyOptions = { requireEnglish: true, holdLinks: true, siteHosts: ["ziscus.com"] };
const LOOSE: PolicyOptions = { requireEnglish: false, holdLinks: false, siteHosts: [] };

describe("isLikelyEnglish", () => {
  it.each([
    "Great article, thanks for sharing!",
    "How does the HTMLRewriter handle concurrent requests? Does it share state across invocations?",
    "Don't you need to route your website through cloudflare for it to work",
    "Hello from Brunei Darussalam Bandar Seri Begawan!",
    "Build #1234 passed. All 56 tests green. Coverage: 94%.",
    "Automoderator please be nice. My name is not my fault.",
    "I think the café's naïve résumé example is fine",
    "Check `const x = foo.bar()` in index.ts, it is the problem",
    "This looks good I think",
    "Excellent writeup, extremely helpful",
    "Introducing Free B2B Data.com company data, free.",
  ])("accepts English: %s", (text) => {
    expect(isLikelyEnglish(text)).toBe(true);
  });

  it.each([
    "hola", "Taco Tuesday", "is this", "Test", "it's good。",
  ])("lets very short Latin-script text through: %s", (text) => {
    expect(isLikelyEnglish(text)).toBe(true);
  });

  it.each([
    ["Cyrillic", "Бренд Rick Owens является нонконформистский лейбл, запущенный в 1994 году"],
    ["CJK", "大家好我是林艳"],
    ["Armenian", "Ողջույն, ես ուզում էի իմանալ ձեր գինը."],
    ["Lithuanian", "Sveiki, aš norėjau sužinoti jūsų kainą."],
    ["Croatian", "Zdravo, htio sam znati vašu cijenu."],
    ["Vietnamese", "Xin chào, tôi muốn biết giá của bạn."],
    ["Galician", "Ola, quería saber o seu prezo."],
    ["Danish", "Hej, jeg ønskede at kende din pris."],
    ["Latin", "Hi, ego volo scire vestri pretium."],
    ["Irish", "Dia duit, theastaigh uaim do phraghas a fháil."],
    ["Spanish", "puto el que lo lea"],
    ["Spanish outreach", "¡Hola! Me topé con tu sitio web mientras navegaba en línea."],
    ["Basque", "Kaixo, zure prezioa jakin nahi nuen."],
  ])("rejects %s", (_lang, text) => {
    expect(isLikelyEnglish(text)).toBe(false);
  });
});

describe("isMostlyLatin", () => {
  it("accepts Latin names, including ones that aren't English words", () => {
    expect(isMostlyLatin('bobby tables";DROP TABLE comments;--')).toBe(true);
    expect(isMostlyLatin("Zoë Ñúñez")).toBe(true);
  });
  it("rejects names in other scripts", () => {
    expect(isMostlyLatin("Рик Овенс")).toBe(false);
    expect(isMostlyLatin("林艳")).toBe(false);
  });
});

describe("contentPolicy — block", () => {
  it.each([
    "https://besplatniy-jurist.ru/",
    "rick-owens-77.ru",
    "pairamount.info",
    "www.example.com",
  ])("blocks a web address as the author name: %s", (author) => {
    const v = contentPolicy(author, "A perfectly normal comment about the post.", LOOSE);
    expect(v).toEqual({ action: "block", reason: expect.stringMatching(/name/) });
  });

  it("does not mistake a dotted name for a domain", () => {
    expect(contentPolicy("J.R.R. Tolkien", "A perfectly normal comment.", LOOSE).action).toBe("pass");
    expect(contentPolicy("node.js fan", "A perfectly normal comment.", LOOSE).action).toBe("pass");
  });

  it("blocks bot-generated names", () => {
    const v = contentPolicy("NAEWTRER1409374NEWETREWT", "MERTHYTJTJ1409374MARTHHDF", LOOSE);
    expect(v.action).toBe("block");
  });

  it.each([
    '<a href="https://portostayguide.com/">Porto accommodation guide</a>',
    "Nice post [url=https://spam.example]cheap[/url]",
    "[link=https://spam.example]x[/link]",
  ])("blocks HTML/BBCode link markup: %s", (body) => {
    expect(contentPolicy("Williamopelo", body, LOOSE).action).toBe("block");
  });

  it("blocks non-English only when requireEnglish is on", () => {
    const body = "Zdravo, htio sam znati vašu cijenu.";
    expect(contentPolicy("Robertaftek", body, STRICT)).toEqual({
      action: "block", reason: "Comments must be written in English",
    });
    expect(contentPolicy("Robertaftek", body, LOOSE).action).toBe("pass");
  });

  it("blocks a non-Latin author name when requireEnglish is on", () => {
    expect(contentPolicy("Рик Овенс", "Nice post, thanks for sharing it.", STRICT).action).toBe("block");
  });
});

describe("contentPolicy — hold", () => {
  it.each([
    "I wrote about this too: https://myblog.dev/comments-from-scratch",
    "The resource behind the link merits checking out http://wikibuilding.org/index.php",
    "Introducing Free B2B Data.com company data, free.",
  ])("holds comments with links when holdLinks is on: %s", (body) => {
    expect(contentPolicy("Alex", body, STRICT)).toEqual({ action: "hold", reason: "contains a link" });
  });

  it("does not hold file names that look like domains", () => {
    expect(contentPolicy("dev", "The bug is in index.ts and render.js, not the README.md", STRICT).action).toBe("pass");
  });

  it("lets links through to the AI when holdLinks is off", () => {
    expect(contentPolicy("Alex", "See https://myblog.dev/post", LOOSE).action).toBe("pass");
  });

  it("holds comments that name the site itself (cold outreach)", () => {
    const opts = { ...STRICT, holdLinks: false };
    const v = contentPolicy("Martin Bell", "Hello ZISCUS.COM team, I noticed a few issues with your SEO.", opts);
    expect(v).toEqual({ action: "hold", reason: "names the site (ziscus.com)" });
  });
});

describe("contentPolicy — pass", () => {
  it.each([
    ["Sarah", "Great article, thanks for sharing!"],
    ["skeptic", "I don't think zero JS is practical. What about accessibility?"],
    ["bobby tables\";DROP TABLE comments;--", "Don't you need to route your website through cloudflare for it to work?"],
    ["anonymous", "nice"],
  ])("passes legitimate comments: [%s] %s", (author, body) => {
    expect(contentPolicy(author, body, STRICT)).toEqual({ action: "pass" });
  });
});
