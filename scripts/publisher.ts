// Publisher onboarding (design 004, section C2): put a blog, a site or any files on Footnote.
//
//   npm run publisher -- init <slug> --name <name> --site <url> [--note <text>]
//   npm run publisher -- add <slug> <file | page URL | RSS/Atom URL> [--doc <name>] [--title <t>] [--url <public url>] [--limit 20] [--fetch] [--force]
//   npm run publisher -- build <slug> [--json] [--all]
//   npm run publisher -- register <slug> --price <units> [--read-price <units>] --key-env <NAME> --uri <url> [--pay-to <address>] [--dry-run]
//
// Every command takes --sources <dir> (default data/sources). Prices are token base units with 6 decimals
// (10000 = $0.01) and must be whole cents. `add` changes the content root: run `register` again afterwards.
// Tistory, Velog and WordPress all publish an RSS or Atom feed; `add` with the feed URL takes every post.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { getAddress, isAddress, keccak256, stringToBytes } from "viem";
import { docOf, extOf, kindOfFile, safeLabel } from "../src/shared/content.ts";
import { kindsOf, loadCorpusDir, type SourceMeta } from "../src/shared/corpus.ts";
import { paths } from "../src/shared/config.ts";

// ------------------------------------------------------------------------------------- arguments

export interface Args {
  pos: string[];
  opt: Record<string, string | true>;
}

export function parseArgs(argv: string[]): Args {
  const pos: string[] = [];
  const opt: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split(/=(.*)/s);
      if (v !== undefined) opt[k!] = v;
      else if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--")) opt[k!] = argv[++i]!;
      else opt[k!] = true;
    } else pos.push(a);
  }
  return { pos, opt };
}

const str = (a: Args, k: string): string | undefined => (typeof a.opt[k] === "string" ? (a.opt[k] as string) : undefined);
const need = (a: Args, k: string): string => {
  const v = str(a, k);
  if (!v) throw new Error(`--${k} is required`);
  return v;
};
const SLUG = /^[a-z0-9][a-z0-9-]{1,47}$/;

export function sourceDir(a: Args, slug: string): string {
  if (!SLUG.test(slug)) throw new Error(`slug must be 2-48 characters of a-z, 0-9 and "-", got "${slug}"`);
  return resolve(str(a, "sources") ?? paths.sources, slug);
}

function readMeta(dir: string): SourceMeta {
  const f = resolve(dir, "source.json");
  if (!existsSync(f)) throw new Error(`${dir} has no source.json: run init first`);
  return JSON.parse(readFileSync(f, "utf8")) as SourceMeta;
}

function writeMeta(dir: string, meta: SourceMeta): void {
  writeFileSync(resolve(dir, "source.json"), JSON.stringify(meta, null, 2) + "\n");
}

// ------------------------------------------------------------------------------------ HTML to text

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", mdash: "—", ndash: "–", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", middot: "·", copy: "©", times: "×", laquo: "«", raquo: "»" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

/** Inner HTML of the first element whose opening tag matches `open`, matched to its own closing tag (nesting counted). */
export function innerOf(html: string, open: RegExp): string | undefined {
  const m = open.exec(html);
  if (!m) return undefined;
  const tag = m[0].match(/^<([a-z0-9]+)/i)?.[1]?.toLowerCase();
  if (!tag) return undefined;
  const start = m.index + m[0].length;
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, "gi");
  re.lastIndex = start;
  let depth = 1;
  for (let t = re.exec(html); t; t = re.exec(html)) {
    if (t[0].endsWith("/>")) continue;
    depth += t[1] ? -1 : 1;
    if (depth === 0) return html.slice(start, t.index);
  }
  return html.slice(start);
}

const DROP = ["script", "style", "noscript", "svg", "iframe", "template", "form", "nav", "header", "footer", "aside", "button", "select"];
/** Where the article is, most specific first. */
const CONTAINERS = [
  /<article\b[^>]*>/i,
  /<main\b[^>]*>/i,
  /<div\b[^>]*class="[^"]*\b(?:entry-content|post-content|article-view|tt_article_useless_p_margin|article-content|post-body|markdown-body)\b[^"]*"[^>]*>/i,
  /<body\b[^>]*>/i,
];

export function pageTitle(html: string): string | undefined {
  const og = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1] ?? html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i)?.[1];
  const t = og ?? html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1];
  const clean = t ? decodeEntities(t.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim() : "";
  return clean || undefined;
}

/** The article part of a page: scripts, navigation, headers, footers and sidebars removed. */
export function mainHtml(html: string): string {
  let h = html.replace(/<!--[\s\S]*?-->/g, "");
  for (const t of DROP) h = h.replace(new RegExp(`<${t}\\b[^>]*>[\\s\\S]*?</${t}>`, "gi"), " ").replace(new RegExp(`<${t}\\b[^>]*/>`, "gi"), " ");
  for (const c of CONTAINERS) {
    const inner = innerOf(h, new RegExp(c.source, c.flags));
    if (inner !== undefined && inner.replace(/<[^>]*>/g, "").trim().length > 0) return inner;
  }
  return h;
}

/**
 * HTML to the markdown that splitDocument reads: headings as "#", paragraphs separated by blank
 * lines, list items as "- ", <pre> as fenced code. Inline markup is dropped.
 */
export function htmlToMarkdown(html: string): string {
  const codes: string[] = [];
  let h = html.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) => {
    const code = decodeEntities(inner.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, "")).replace(/\n+$/, "");
    codes.push(code);
    return `\n\n\u0000${codes.length - 1}\u0000\n\n`;
  });
  h = h.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, n: string, inner: string) => `\n\n${"#".repeat(Number(n))} ${inner.replace(/<[^>]*>/g, " ")}\n\n`);
  h = h.replace(/<li\b[^>]*>/gi, "\n\n- ").replace(/<\/li>/gi, "\n\n");
  h = h.replace(/<\/(?:td|th)>/gi, " | ");
  h = h.replace(/<br\s*\/?>/gi, "\n");
  h = h.replace(/<\/?(?:p|div|section|blockquote|tr|table|thead|tbody|ul|ol|figure|figcaption|dl|dd|dt|hr|details|summary)\b[^>]*>/gi, "\n\n");
  h = decodeEntities(h.replace(/<[^>]*>/g, ""));
  const blocks = h
    .split(/\n[ \t\u00a0]*\n/)
    .map((b) => b.trim())
    .filter(Boolean)
    .map((b) => {
      const code = b.match(/^\u0000(\d+)\u0000$/);
      if (code) return "```\n" + codes[Number(code[1])] + "\n```";
      const one = b.replace(/[ \t\u00a0]+/g, " ").replace(/ *\n */g, b.startsWith("#") || b.startsWith("- ") ? " " : "\n");
      return one.replace(/ \|\s*$/, "");
    })
    .filter((b) => b.replace(/[|\s-]/g, "") !== "");
  return blocks.join("\n\n") + "\n";
}

// -------------------------------------------------------------------------------------------- feeds

export interface FeedItem {
  title: string;
  link: string;
  html: string;
}

const unCdata = (s: string) => {
  const m = s.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  return m ? m[1]! : decodeEntities(s);
};
const tagText = (xml: string, tag: string): string | undefined => {
  const m = xml.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "i"));
  return m ? unCdata(m[1]!) : undefined;
};

export function isFeed(body: string): boolean {
  return /<(?:rss|feed|rdf:RDF)\b/i.test(body.slice(0, 4000));
}

/** Items of an RSS 2.0, RSS 1.0 or Atom feed, in feed order. */
export function parseFeed(xml: string): FeedItem[] {
  const atom = /<feed\b/i.test(xml.slice(0, 4000));
  const blocks = [...xml.matchAll(atom ? /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi : /<item\b[^>]*>([\s\S]*?)<\/item>/gi)].map((m) => m[1]!);
  return blocks.map((b) => {
    const title = decodeEntities((tagText(b, "title") ?? "").replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
    let link = "";
    if (atom) {
      const links = [...b.matchAll(/<link\b([^>]*)\/?>/gi)].map((m) => m[1]!);
      const pick = links.find((l) => /rel=["']alternate["']/i.test(l)) ?? links.find((l) => !/rel=/i.test(l)) ?? links[0];
      link = pick?.match(/href=["']([^"']+)["']/i)?.[1] ?? "";
    } else link = (tagText(b, "link") ?? tagText(b, "guid") ?? "").trim();
    const html = tagText(b, "content:encoded") ?? tagText(b, "content") ?? tagText(b, "description") ?? tagText(b, "summary") ?? "";
    return { title, link: decodeEntities(link), html };
  });
}

/** A file-name-safe document name: Latin letters, digits, Hangul and "-", at most 60 characters. */
export function slugify(s: string, fallbackSeed = s): string {
  const t = s
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^a-z0-9\uac00-\ud7a3]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  if (t && !/^\d+$/.test(t)) return t;
  if (t) return `post-${t}`;
  return `doc-${keccak256(stringToBytes(fallbackSeed)).slice(2, 10)}`;
}

/** A document name for a page: the last part of its path (Tistory's numeric ids become post-123), else its title. */
export function docNameFor(url: string, title?: string): string {
  let seg = "";
  try {
    seg = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() ?? "").replace(/\.(html?|php)$/i, "");
  } catch {
    /* not a URL */
  }
  return slugify(seg || title || url, url);
}

// ---------------------------------------------------------------------------------------- commands

async function fetchText(url: string): Promise<{ body: string; type: string }> {
  const res = await fetch(url, { headers: { "user-agent": "footnote-publisher-cli/0.1 (+https://github.com/Jeonsubb/footnote)", accept: "text/html,application/xhtml+xml,application/rss+xml,application/atom+xml,application/xml;q=0.9,*/*;q=0.5" }, redirect: "follow", signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return { body: await res.text(), type: res.headers.get("content-type") ?? "" };
}

export function init(a: Args): string {
  const slug = a.pos[1] ?? "";
  const dir = sourceDir(a, slug);
  if (existsSync(resolve(dir, "source.json")) && !a.opt.force) throw new Error(`${dir}/source.json exists (use --force to overwrite)`);
  mkdirSync(dir, { recursive: true });
  const meta: SourceMeta = { name: need(a, "name"), site: need(a, "site"), ...(str(a, "note") ? { note: str(a, "note")! } : {}), docs: {} };
  writeMeta(dir, meta);
  return `created ${dir}/source.json`;
}

/** Writes one document unless it is there already (or --force); returns what happened. */
function putDoc(dir: string, meta: SourceMeta, doc: string, ext: string, body: string, title: string, url: string, force: boolean): string {
  const file = resolve(dir, `${doc}${ext}`);
  if (existsSync(file) && !force) return `skipped ${doc}${ext} (exists)`;
  writeFileSync(file, body);
  meta.docs[doc] = { title: safeLabel(title, 120), url };
  return `added ${doc}${ext}  ${title}`;
}

export async function add(a: Args): Promise<string[]> {
  const slug = a.pos[1] ?? "";
  const what = a.pos[2];
  if (!what) throw new Error("add needs a file, a page URL or a feed URL");
  const dir = sourceDir(a, slug);
  const meta = readMeta(dir);
  const force = a.opt.force === true;
  const out: string[] = [];

  if (/^https?:\/\//i.test(what)) {
    const { body } = await fetchText(what);
    if (isFeed(body)) {
      const limit = Number(str(a, "limit") ?? 20);
      for (const item of parseFeed(body).slice(0, limit)) {
        let html = item.html;
        // a feed that carries only summaries: take the post itself
        if ((a.opt.fetch || htmlToMarkdown(html).length < 200) && item.link) html = mainHtml((await fetchText(item.link)).body);
        const md = `# ${item.title}\n\n${htmlToMarkdown(html)}`;
        out.push(putDoc(dir, meta, docNameFor(item.link, item.title), ".md", md, item.title || item.link, item.link || meta.site, force));
      }
    } else {
      const title = str(a, "title") ?? pageTitle(body) ?? what;
      const md = `# ${title}\n\n${htmlToMarkdown(mainHtml(body))}`;
      out.push(putDoc(dir, meta, str(a, "doc") ?? docNameFor(what, title), ".md", md, title, str(a, "url") ?? what, force));
    }
  } else {
    if (!existsSync(what)) throw new Error(`no such file: ${what}`);
    const name = basename(what);
    const ext = extOf(name);
    const doc = str(a, "doc") ?? slugify(docOf(name));
    const title = str(a, "title") ?? docOf(name);
    const url = str(a, "url") ?? meta.site;
    if (kindOfFile(name)) {
      const target = resolve(dir, `${doc}${ext}`);
      if (existsSync(target) && !force) out.push(`skipped ${doc}${ext} (exists)`);
      else {
        copyFileSync(what, target);
        meta.docs[doc] = { title: safeLabel(title, 120), url };
        out.push(`added ${doc}${ext}  (${kindOfFile(name)})`);
      }
    } else if (ext === ".html" || ext === ".htm") {
      const html = readFileSync(what, "utf8");
      out.push(putDoc(dir, meta, doc, ".md", `# ${str(a, "title") ?? pageTitle(html) ?? title}\n\n${htmlToMarkdown(mainHtml(html))}`, str(a, "title") ?? pageTitle(html) ?? title, url, force));
    } else if (ext === ".txt") {
      out.push(putDoc(dir, meta, doc, ".md", readFileSync(what, "utf8").replace(/\r\n?/g, "\n"), title, url, force));
    } else throw new Error(`${name}: not a content file (.md, .txt, .html, code, .vtt, .srt or .csv)`);
  }
  writeMeta(dir, meta);
  out.push("the content root changed: run build, then register to put the new root on the ledger");
  return out;
}

export interface BuildSummary {
  slug: string;
  sourceId: string;
  root: string;
  passageCount: number;
  kinds: string[];
  byKind: Record<string, number>;
  byDoc: Record<string, number>;
  passages: { index: number; kind: string; doc: string; loc?: string; text: string }[];
}

export function buildSummary(dir: string, slug: string): BuildSummary {
  const c = loadCorpusDir(dir, slug);
  const byKind: Record<string, number> = {};
  const byDoc: Record<string, number> = {};
  for (const p of c.passages) {
    byKind[p.kind ?? "text"] = (byKind[p.kind ?? "text"] ?? 0) + 1;
    byDoc[p.doc] = (byDoc[p.doc] ?? 0) + 1;
  }
  return { slug, sourceId: c.sourceId, root: c.root, passageCount: c.passages.length, kinds: kindsOf(c), byKind, byDoc, passages: c.passages.map((p) => ({ index: p.index, kind: p.kind ?? "text", doc: p.doc, ...(p.loc ? { loc: p.loc } : {}), text: p.text })) };
}

export function build(a: Args): string[] {
  const slug = a.pos[1] ?? "";
  const s = buildSummary(sourceDir(a, slug), slug);
  if (a.opt.json) return [JSON.stringify(s, null, 2)];
  const lines = [`source   ${s.slug}`, `id       ${s.sourceId}`, `root     ${s.root}`, `passages ${s.passageCount}  (${Object.entries(s.byKind).map(([k, n]) => `${k} ${n}`).join(", ")})`, ""];
  const show = a.opt.all ? s.passages : s.passages.slice(0, 40);
  for (const p of show) lines.push(`${String(p.index).padStart(4)}  ${p.kind.padEnd(10)} ${p.doc}${p.loc ? ` ${p.loc}` : ""}  ${p.text.length > 90 ? `${p.text.slice(0, 90)}…` : p.text}`);
  if (show.length < s.passages.length) lines.push(`… ${s.passages.length - show.length} more (--all)`);
  return lines;
}

/** Whole cents only: the gateway charges cents, so every tab must be a whole number of them. */
export function units(v: string, what: string, allowZero: boolean): bigint {
  if (!/^\d+$/.test(v)) throw new Error(`${what} must be a whole number of base units (10000 = $0.01), got "${v}"`);
  const n = BigInt(v);
  if (n === 0n && allowZero) return n;
  if (n <= 0n || n % 10_000n !== 0n) throw new Error(`${what} must be a positive whole number of cents (a multiple of 10000), got ${v}`);
  return n;
}

export async function register(a: Args): Promise<string[]> {
  const slug = a.pos[1] ?? "";
  const dir = sourceDir(a, slug);
  const corpus = loadCorpusDir(dir, slug);
  const price = units(need(a, "price"), "--price", false);
  const readPrice = units(str(a, "read-price") ?? "0", "--read-price", true);
  const uri = need(a, "uri");
  if (!/^https?:\/\//.test(uri)) throw new Error("--uri must be the http(s) address of this publisher's agent, e.g. https://example.com/pub/<slug>");
  const keyEnv = need(a, "key-env");
  const { accountFromEnv } = await import("../src/chain/client.ts");
  const ledger = await import("../src/chain/ledger.ts");
  const { settings } = await import("../src/shared/config.ts");
  const account = accountFromEnv(keyEnv);
  const payToRaw = str(a, "pay-to");
  if (payToRaw && !isAddress(payToRaw)) throw new Error("--pay-to must be an address");
  const payTo = payToRaw ? getAddress(payToRaw) : account.address;
  const trainPrice = units(str(a, "train-price") ?? "0", "--train-price", true);
  const args = { sourceId: corpus.sourceId, payTo, price, readPrice, trainPrice, root: corpus.root, count: corpus.passages.length, uri };
  const dry = a.opt["dry-run"] === true;
  const out = [`chain ${settings.chainId()}  ledger ${settings.ledger()}  owner ${account.address}`, `source ${slug} ${corpus.sourceId}  root ${corpus.root}  passages ${corpus.passages.length}`];
  const onChain = await ledger.getSource(corpus.sourceId);
  if (!onChain) {
    const bond = await ledger.minBond();
    out.push(`new source: price ${price}, read price ${readPrice}, payTo ${payTo}, bond ${bond} wei (returned after retireSource and a 7-day wait)`);
    if (!dry) out.push(`registered  tx ${await ledger.registerSource(account, { ...args, bond })}`);
  } else {
    if (onChain.retired) throw new Error(`${slug} is retired on the ledger and cannot come back; register under a new slug`);
    if (onChain.owner.toLowerCase() !== account.address.toLowerCase()) throw new Error(`${slug} is owned by ${onChain.owner}, not by ${account.address} (${keyEnv})`);
    const changed = onChain.contentRoot !== corpus.root || onChain.passageCount !== corpus.passages.length || onChain.pricePerCitation !== price || onChain.pricePerRead !== readPrice || onChain.uri !== uri || onChain.payTo.toLowerCase() !== payTo.toLowerCase() || !onChain.active;
    if (!changed) out.push(`unchanged (version ${onChain.version})`);
    else {
      out.push(`update: ${onChain.contentRoot !== corpus.root ? "new content (version goes up), " : ""}price ${onChain.pricePerCitation} -> ${price}, read price ${onChain.pricePerRead} -> ${readPrice}`);
      if (!dry) out.push(`updated  tx ${await ledger.updateSource(account, { ...args, active: true })}`);
    }
  }
  if (dry) out.push("dry run: nothing was sent");
  return out;
}

const USAGE = `usage:
  publisher init <slug> --name <name> --site <url> [--note <text>]
  publisher add <slug> <file | page URL | feed URL> [--doc <name>] [--title <t>] [--url <public url>] [--limit 20] [--fetch] [--force]
  publisher build <slug> [--json] [--all]
  publisher register <slug> --price <units> [--read-price <units>] --key-env <NAME> --uri <url> [--pay-to <address>] [--dry-run]
  every command: [--sources <dir>] (default data/sources)`;

export async function main(argv: string[]): Promise<string[]> {
  const a = parseArgs(argv);
  switch (a.pos[0]) {
    case "init":
      return [init(a)];
    case "add":
      return add(a);
    case "build":
      return build(a);
    case "register":
      return register(a);
    default:
      return [USAGE];
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then(
    (lines) => console.log(lines.join("\n")),
    (e) => {
      console.error(`error: ${(e as Error).message.split("\n")[0]}`);
      process.exit(1);
    },
  );
}
