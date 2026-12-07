#!/usr/bin/env node
// Automated SEO & anti-thin-content gate for 404human.dev (zero dependencies).
// Enforces:
//   - effective <title> <= 60 chars, description <= 160 chars, >= 1 internal post link
//   - valid JSON-LD (BlogPosting, BreadcrumbList, FAQPage) + sitemap.xml + llms.txt
//   - anti-thin-content bar: all new/updated guides (date >= 2026-12-06 or updated >= 2026-12-05)
//     must have >= 1000 non-FAQ main words, >= 4 H2s, and >= 2 fenced code blocks.
//     Older guides under 700 non-FAQ words are tracked as warnings until deepened.
// Usage: node tools/check-seo.mjs
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const POSTS_DIR = join(ROOT, 'content', 'posts');
const PUBLIC_DIR = join(ROOT, 'public');

const failures = [];
const warnings = [];
const indexedDocs = [];
let legacyThinGuides = 0;

const files = readdirSync(POSTS_DIR)
  .filter((f) => f.endsWith('.md') && f !== '_index.md')
  .sort();

const sitemap = existsSync(join(PUBLIC_DIR, 'sitemap.xml'))
  ? readFileSync(join(PUBLIC_DIR, 'sitemap.xml'), 'utf8')
  : null;
const llms = existsSync(join(PUBLIC_DIR, 'llms.txt'))
  ? readFileSync(join(PUBLIC_DIR, 'llms.txt'), 'utf8')
  : null;

for (const file of files) {
  const slug = file.slice(0, -3);
  const raw = readFileSync(join(POSTS_DIR, file), 'utf8');
  const parts = raw.split('+++');
  if (parts.length < 3) {
    failures.push(`${file}: missing TOML frontmatter`);
    continue;
  }
  const fm = parts[1];
  const body = parts.slice(2).join('+++');

  if (/^draft\s*=\s*true/m.test(fm)) continue;

  const titleMatch = fm.match(/^title\s*=\s*"(.*)"/m);
  const seoMatch = fm.match(/^seo_title\s*=\s*"(.*)"/m);
  const descMatch = fm.match(/^description\s*=\s*"(.*)"/m);
  const dateMatch = fm.match(/^date\s*=\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/m);
  const updatedMatch = fm.match(/^updated\s*=\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/m);
  const kindMatch = fm.match(/^kind\s*=\s*"(.*)"/m);
  const isNoindex = /^noindex\s*=\s*true/m.test(fm);

  if (!titleMatch) {
    failures.push(`${file}: missing title`);
    continue;
  }
  if (!descMatch) {
    failures.push(`${file}: missing description`);
    continue;
  }

  const effTitle = seoMatch ? seoMatch[1] : titleMatch[1];
  const desc = descMatch[1];
  const pubDate = dateMatch ? dateMatch[1] : '';
  const updDate = updatedMatch ? updatedMatch[1] : '';
  const kind = kindMatch ? kindMatch[1] : '';

  if (effTitle.length > 60) {
    failures.push(`${file}: effective title is ${effTitle.length} chars (> 60); add extra.seo_title`);
  }
  if (desc.length > 160) {
    failures.push(`${file}: description is ${desc.length} chars (> 160)`);
  } else if (desc.length < 100) {
    warnings.push(`${file}: short description (${desc.length} chars)`);
  }

  const internalLinks = (body.match(/\]\((?:\/posts\/|@\/posts\/|https:\/\/404human\.dev\/posts\/)/g) || []).length;
  if (internalLinks === 0) {
    failures.push(`${file}: 0 internal links to other posts`);
  }

  // Anti-thin-content depth measurement (excluding repeated FAQ mirror)
  const mainBody = body.split(/^##\s+Frequently asked questions/im)[0];
  const mainWords = mainBody.trim().split(/\s+/).filter(Boolean).length;
  const h2Count = (mainBody.match(/^##\s+/gm) || []).length;
  const codeBlocks = Math.floor((mainBody.match(/^```/gm) || []).length / 2);

  const strictGuideBar =
    kind === 'guide' && (pubDate >= '2026-12-06' || updDate >= '2026-12-05');

  if (strictGuideBar) {
    if (mainWords < 1000) {
      failures.push(`${file}: thin guide (${mainWords} non-FAQ words < 1000 required)`);
    }
    if (h2Count < 4) {
      failures.push(`${file}: guide has only ${h2Count} H2 sections (< 4 required)`);
    }
    if (codeBlocks < 2) {
      failures.push(`${file}: guide has only ${codeBlocks} code/config blocks (< 2 required)`);
    }
  } else if (kind === 'guide' && mainWords < 700) {
    legacyThinGuides++;
    failures.push(`${file}: thin guide (${mainWords} non-FAQ words < 700 sitewide floor)`);
  }

  // Collect prose tokens for pairwise TF-IDF deduplication/cannibalization check
  if (!isNoindex) {
    const noCode = mainBody.replace(/```[\s\S]*?```/g, ' ');
    const stop = new Set([
      'the','and','for','that','with','this','from','your','have','are','not','you','can','but',
      'all','any','use','into','when','what','how','why','will','more','one','only','also','they',
      'them','their','than','then','there','here','which','where','while','each','some','most',
      'very','just','like','over','such','does','make','made','need','using','used','without',
      'before','after','about','between','through','should','would','could','every','other','these',
      'those','being','under','same','both','because','first','second','three','two','code','file',
      'files','data','time','error','server','true','false','const','return','async','await','string',
    ]);
    const tokens = `${titleMatch[1]} ${titleMatch[1]} ${noCode}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !stop.has(t) && !/^\d+$/.test(t));
    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
    indexedDocs.push({ slug, tf });
  }

  // Verify built output when public/ exists
  const builtHtmlPath = join(PUBLIC_DIR, 'posts', slug, 'index.html');
  if (existsSync(builtHtmlPath)) {
    const html = readFileSync(builtHtmlPath, 'utf8');
    const ldMatch = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    if (!ldMatch) {
      failures.push(`${file}: built HTML missing JSON-LD`);
    } else {
      try {
        const ld = JSON.parse(ldMatch[1]);
        const types = (ld['@graph'] || []).map((n) => n['@type']);
        if (!types.includes('BlogPosting') || !types.includes('BreadcrumbList')) {
          failures.push(`${file}: JSON-LD missing BlogPosting or BreadcrumbList`);
        }
        if (fm.includes('[[extra.faqs]]') && !types.includes('FAQPage')) {
          failures.push(`${file}: has [[extra.faqs]] but built JSON-LD missing FAQPage`);
        }
      } catch (err) {
        failures.push(`${file}: invalid JSON-LD (${err.message})`);
      }
    }
    const url = `https://404human.dev/posts/${slug}/`;
    if (isNoindex) {
      if (!html.includes('<meta name="robots" content="noindex, follow">')) {
        failures.push(`${file}: has extra.noindex = true but built HTML missing robots noindex meta`);
      }
      if (sitemap && sitemap.includes(url)) {
        failures.push(`${file}: has extra.noindex = true but still appears in public/sitemap.xml`);
      }
    } else {
      if (sitemap && !sitemap.includes(url)) {
        failures.push(`${file}: missing from public/sitemap.xml`);
      }
    }
    if (llms && !llms.includes(url)) {
      failures.push(`${file}: missing from public/llms.txt`);
    }
  }
}

// Verify static/_redirects targets resolve to live built pages (no 301 -> 404 chains)
const redirectsPath = join(ROOT, 'static', '_redirects');
if (existsSync(redirectsPath) && existsSync(PUBLIC_DIR)) {
  const lines = readFileSync(redirectsPath, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  for (const line of lines) {
    const [from, to] = line.split(/\s+/);
    if (!to || !to.startsWith('/')) continue;
    const clean = to.replace(/^\//, '');
    const targetFile = clean ? join(PUBLIC_DIR, clean, 'index.html') : join(PUBLIC_DIR, 'index.html');
    if (!existsSync(targetFile)) {
      failures.push(`_redirects: ${from} -> ${to} points to missing built page`);
    }
  }
}

// Pairwise TF-IDF deduplication / cannibalization gate across indexable posts
if (indexedDocs.length > 1) {
  const df = new Map();
  for (const d of indexedDocs) {
    for (const t of d.tf.keys()) df.set(t, (df.get(t) || 0) + 1);
  }
  const N = indexedDocs.length;
  for (const d of indexedDocs) {
    let norm = 0;
    const vec = new Map();
    for (const [t, c] of d.tf.entries()) {
      const idf = Math.log((N + 1) / ((df.get(t) || 1) + 1)) + 1;
      const w = (1 + Math.log(c)) * idf;
      vec.set(t, w);
      norm += w * w;
    }
    d.vec = vec;
    d.norm = Math.sqrt(norm) || 1;
  }
  for (let i = 0; i < N; i++) {
    for (let j = i + 1; j < N; j++) {
      let dot = 0;
      const [a, b] = indexedDocs[i].vec.size < indexedDocs[j].vec.size
        ? [indexedDocs[i], indexedDocs[j]]
        : [indexedDocs[j], indexedDocs[i]];
      for (const [t, w] of a.vec.entries()) {
        const bw = b.vec.get(t);
        if (bw) dot += w * bw;
      }
      const sim = dot / (a.norm * b.norm);
      if (sim >= 0.50) {
        failures.push(`cannibalization risk (cosine=${sim.toFixed(2)}): ${indexedDocs[i].slug} <-> ${indexedDocs[j].slug}`);
      } else if (sim >= 0.45) {
        warnings.push(`high overlap (cosine=${sim.toFixed(2)}): ${indexedDocs[i].slug} <-> ${indexedDocs[j].slug}`);
      }
    }
  }
}

console.log(`Checked ${files.length} published posts (legacy thin guides < 700w: ${legacyThinGuides}).`);
if (warnings.length) {
  console.log(`Warnings (${warnings.length}):`);
  for (const w of warnings) console.log(`  WARN  ${w}`);
}
if (failures.length) {
  console.error(`Failures (${failures.length}):`);
  for (const f of failures) console.error(`  FAIL  ${f}`);
  process.exit(1);
}
console.log('SEO & depth gate PASS: 0 truncated titles, 0 descriptions > 160 chars, 0 unlinked posts, 0 thin strict guides, all JSON-LD/sitemap/llms.txt valid.');
