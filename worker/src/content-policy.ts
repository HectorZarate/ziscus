/**
 * Layer 1: deterministic content policy.
 *
 * Runs after the structural filter (which only stops malformed payloads) and
 * before the AI classifier. Every rule here encodes a pattern seen in real
 * spam that an 8B model let through, so they are cheap, testable and do not
 * depend on the model's mood:
 *
 *   block — reject with 400, nothing is stored. Used only where no legitimate
 *           commenter is affected, or where the commenter can fix it and the
 *           message tells them how.
 *   hold  — store, but never auto-approve: the comment waits in pending for a
 *           human. The AI may still escalate it to spam.
 */

export type PolicyVerdict =
  | { action: "pass" }
  | { action: "block"; reason: string }
  | { action: "hold"; reason: string };

export interface PolicyOptions {
  /** Reject comments that are not written in English. */
  requireEnglish: boolean;
  /** Never auto-approve a comment that contains a link or a bare domain. */
  holdLinks: boolean;
  /** The site's own hostnames (ALLOWED_ORIGINS). Cold outreach names them. */
  siteHosts: string[];
}

const PASS: PolicyVerdict = { action: "pass" };

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

const URL_RE = /\bhttps?:\/\/\S+|\bwww\.\S+/gi;

/**
 * TLDs that show up in spam and in ordinary link-sharing. Deliberately not
 * every TLD: ".js" / ".ts" / ".md" / ".py" are file names in a technical
 * comment, not domains.
 */
const TLDS = [
  "com", "net", "org", "info", "biz", "pro", "xyz", "top", "site", "online",
  "shop", "store", "club", "live", "link", "click", "icu", "buzz", "io", "co",
  "cc", "me", "ru", "su", "ua", "by", "kz", "uk", "us", "de", "fr", "es", "it",
  "pl", "nl", "br", "in", "cn", "jp", "vn", "tk", "ml", "ga", "cf", "gq",
];
const DOMAIN_RE = new RegExp(
  `(?:^|[^\\p{L}\\p{N}@.-])((?:[\\p{L}\\p{N}-]+\\.)+(?:${TLDS.join("|")}))(?![\\p{L}\\p{N}-])`,
  "iu",
);

/** HTML anchors and BBCode links: no plain-text comment form produces them. */
const LINK_MARKUP_RE = /<a\s[^>]*href|\[url[\]=]|\[link[\]=]/i;

function hasLink(text: string): boolean {
  URL_RE.lastIndex = 0;
  return URL_RE.test(text) || DOMAIN_RE.test(text);
}

// ---------------------------------------------------------------------------
// Author
// ---------------------------------------------------------------------------

/**
 * Bot-generated names like "NAEWTRER1409374NEWETREWT": letters, a run of
 * five or more digits, letters.
 */
const GENERATED_NAME_RE = /[A-Za-z]{4,}\d{5,}[A-Za-z]{4,}/;

// ---------------------------------------------------------------------------
// Language
// ---------------------------------------------------------------------------

/**
 * Frequent English words. Greetings ("hi", "hello") are deliberately absent:
 * multilingual spam opens with an English greeting and then switches.
 */
const ENGLISH = new Set(`
the be to of and a an in that have has had i it for not on with he she as you
do does did at this but his her by from they we our us or will would can could
should my me your yours one all there their them what so up out if about who
which when where why how get got go make like just know take into than then
now look only come its over think also back after use used using two first
well way even new want because any these those give day most is are was were
been being am don't can't won't isn't i'm i've it's that's you're there's
very really much more many some such no yes thanks thank great nice good
here same other each every while still too own need see work works working
question article post project page site code thing things something
please sure maybe ok okay love cool awesome amazing excellent perfect
helpful useful interesting cheers wow free
`.trim().split(/\s+/));

/**
 * Frequent function words of other languages seen in spam. Only consulted
 * when an English word also appears ("Hej, jeg ønskede at kende din pris"
 * contains "at"); words that are also common English are left out.
 */
const FOREIGN = new Set(`
el la los las que y en por para con una es lo se del al pero muy como hola
quería saber precio os um uma não você seu sua com olá do da dos das em é
le les des est et je vous nous pas une du au avec pour dans sur bonjour votre
prix qui der das und ist ich nicht sie ein eine mit auf für zu von den dem
wie wollte ihren preis il di che è non per sono ciao della het een ik niet
van zijn wil uw prijs jeg og er det ikke til du din och jag är inte hej pris
vil nie się jest czy ale jak tak sam je da ne vašu htio zdravo cijenu și
este pentru salut ve bir bu için merhaba fiyat dan yang saya ini itu untuk
tidak halo harga szia meg az hogy nem kam të di ek wou jou ego volo ech wollt
dia duit uaim kaixo zure nahi nuen sawubona
`.trim().split(/\s+/));

/** Text to ignore when judging language: links, code, emails, @mentions. */
const NON_PROSE_RE = /```[\s\S]*?```|`[^`]*`|\bhttps?:\/\/\S+|\bwww\.\S+|\S+@\S+\.\S+|@\S+/gi;

const MAX_NON_LATIN_RATIO = 0.15;
const MAX_DIACRITIC_RATIO = 0.2;
const MIN_ENGLISH_RATIO = 0.08;
/** Below this many words there is too little text to judge a Latin script. */
const MIN_WORDS_TO_JUDGE = 3;
/**
 * Unaccented text this short with no known word in either list carries no
 * evidence ("Excellent writeup, extremely helpful"); it is passed on rather
 * than blocked.
 */
const MAX_WORDS_WITHOUT_EVIDENCE = 7;

const BARE_DOMAIN_RE = new RegExp(DOMAIN_RE.source, "giu");

/**
 * True when at most MAX_NON_LATIN_RATIO of the letters are outside the Latin
 * script (Cyrillic, CJK, Armenian…). Text without letters passes.
 */
export function isMostlyLatin(text: string): boolean {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length === 0) return true;
  const latin = text.match(/\p{Script=Latin}/gu) ?? [];
  return 1 - latin.length / letters.length <= MAX_NON_LATIN_RATIO;
}

/**
 * Heuristic English check. Tuned on ziscus.com's own history: every
 * non-English spam comment fails it and every legitimate comment passes.
 * It errs towards passing very short Latin-script text ("hola", "Taco
 * Tuesday"): there is not enough signal to judge, and the AI still sees it.
 */
export function isLikelyEnglish(text: string): boolean {
  const prose = text.replace(NON_PROSE_RE, " ").replace(BARE_DOMAIN_RE, " ");
  if (!isMostlyLatin(prose)) return false;
  const latin = prose.match(/\p{Script=Latin}/gu) ?? [];
  if (latin.length === 0) return true;

  const words = (prose.toLowerCase().match(/[\p{Script=Latin}']+/gu) ?? [])
    .map((w) => w.replace(/^'+|'+$/g, ""))
    .filter(Boolean);
  if (words.length < MIN_WORDS_TO_JUDGE) return true;

  // Vietnamese and the like: accents on a large share of letters. Loanwords
  // ("café", "naïve") stay well under the ratio.
  const diacritics = latin.filter((c) => c.charCodeAt(0) > 0x7f).length;
  if (diacritics / latin.length > MAX_DIACRITIC_RATIO) return false;

  let english = 0;
  let foreign = 0;
  for (const w of words) {
    if (ENGLISH.has(w)) english++;
    if (FOREIGN.has(w)) foreign++;
  }
  if (english === 0 && foreign === 0 && diacritics === 0 && words.length <= MAX_WORDS_WITHOUT_EVIDENCE) {
    return true;
  }
  return english > 0 && english > foreign && english / words.length >= MIN_ENGLISH_RATIO;
}

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

export function contentPolicy(author: string, body: string, opts: PolicyOptions): PolicyVerdict {
  // --- block: rules no legitimate commenter trips -------------------------
  if (hasLink(author)) {
    return { action: "block", reason: "Your name can't be a web address" };
  }
  if (GENERATED_NAME_RE.test(author)) {
    return { action: "block", reason: "Please use a real name" };
  }
  if (LINK_MARKUP_RE.test(body)) {
    return { action: "block", reason: "HTML and BBCode links aren't supported. Paste the plain address instead" };
  }
  // Names are judged by script only: "Bobby Tables" has no English grammar.
  if (opts.requireEnglish && !(isLikelyEnglish(body) && isMostlyLatin(author))) {
    return { action: "block", reason: "Comments must be written in English" };
  }

  // --- hold: plausible, but a human decides --------------------------------
  if (opts.holdLinks && hasLink(body)) {
    return { action: "hold", reason: "contains a link" };
  }
  const lowered = body.toLowerCase();
  const namedHost = opts.siteHosts.find((h) => h && lowered.includes(h.toLowerCase()));
  if (namedHost) {
    return { action: "hold", reason: `names the site (${namedHost})` };
  }

  return PASS;
}
