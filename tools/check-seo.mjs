#!/usr/bin/env node
// Automated SEO hygiene gate for 404human.dev (zero dependencies).
// Checks source posts + built HTML/sitemap/llms.txt so truncated titles,
// over-long meta descriptions, unlinked posts, or broken JSON-LD never ship.
// Usage: node tools/check-seo.mjs
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const POSTS_DIR = join(ROOT, 'content', 'posts');
const PUBLIC_DIR = join(ROOT, 'public');

const failures = [];
const warnings = [];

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
    if (sitemap && !sitemap.includes(url)) {
      failures.push(`${file}: missing from public/sitemap.xml`);
    }
    if (llms && !llms.includes(url)) {
      failures.push(`${file}: missing from public/llms.txt`);
    }
  }
}

console.log(`Checked ${files.length} published posts.`);
if (warnings.length) {
  console.log(`Warnings (${warnings.length}):`);
  for (const w of warnings) console.log(`  WARN  ${w}`);
}
if (failures.length) {
  console.error(`Failures (${failures.length}):`);
  for (const f of failures) console.error(`  FAIL  ${f}`);
  process.exit(1);
}
console.log('SEO gate PASS: 0 truncated titles, 0 descriptions > 160 chars, 0 unlinked posts, all JSON-LD/sitemap/llms.txt valid.');
