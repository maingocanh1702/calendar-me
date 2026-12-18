// Contract tests for the compact mobile landing page (/) markup and scoped CSS rules.
// Reads raw source via Vite `?raw` (same pattern as ui-guest-text-safety.test.ts) so assertions run in workerd.
import { describe, expect, it } from 'vitest';
import { PAGE_COPY } from '../src/data/meet';
import cssSource from '../src/styles/global.css?raw';

const SOURCES: Record<string, string> = import.meta.glob('../src/pages/index.astro', {
  query: '?raw',
  import: 'default',
  eager: true,
});

const indexSource = SOURCES['../src/pages/index.astro'];

type MediaBlock = { query: string; body: string };

/** Extracts all top-level `@media <query> { <body> }` blocks using balanced braces. */
function extractMediaBlocks(css: string): MediaBlock[] {
  const blocks: MediaBlock[] = [];
  const pattern = /@media\s+([^{]+?)\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(css)) !== null) {
    let depth = 1;
    let i = match.index + match[0].length;
    const start = i;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') depth--;
      i++;
    }
    blocks.push({ query: match[1].trim().replace(/\s+/g, ' '), body: css.slice(start, i - 1) });
  }
  return blocks;
}

/** Evaluates width-based media queries used for .desk-only / .mobile-only visibility at an arbitrary CSS px width. */
function matchesWidthQuery(query: string, widthPx: number): boolean | null {
  const maxOnly = query.match(/^\(\s*max-width:\s*([\d.]+)px\s*\)$/);
  if (maxOnly) return widthPx <= Number(maxOnly[1]);
  const minOnly = query.match(/^\(\s*min-width:\s*([\d.]+)px\s*\)$/);
  if (minOnly) return widthPx >= Number(minOnly[1]);
  const notMax = query.match(/^not all and \(\s*max-width:\s*([\d.]+)px\s*\)$/);
  if (notMax) return !(widthPx <= Number(notMax[1]));
  const gtWidth = query.match(/^\(\s*width\s*>\s*([\d.]+)px\s*\)$/);
  if (gtWidth) return widthPx > Number(gtWidth[1]);
  const lteWidth = query.match(/^\(\s*width\s*<=\s*([\d.]+)px\s*\)$/);
  if (lteWidth) return widthPx <= Number(lteWidth[1]);
  return null;
}

function isHiddenAtWidth(mediaBlocks: MediaBlock[], selectorPattern: RegExp, widthPx: number): boolean {
  const globalPattern = new RegExp(
    selectorPattern.source,
    selectorPattern.flags.includes('g') ? selectorPattern.flags : `${selectorPattern.flags}g`,
  );
  return mediaBlocks.some((block) => {
    const matches = matchesWidthQuery(block.query, widthPx);
    if (!matches) return false;
    for (const rule of block.body.matchAll(globalPattern)) {
      if (/display:\s*none\s*!important/.test(rule[1])) return true;
    }
    return false;
  });
}

describe('mobile landing page markup (index.astro)', () => {
  it('reads index.astro and global.css raw sources', () => {
    expect(typeof indexSource).toBe('string');
    expect(indexSource.length).toBeGreaterThan(0);
    expect(typeof cssSource).toBe('string');
    expect(cssSource.length).toBeGreaterThan(0);
  });

  it('hides the eyebrow on mobile via desk-only', () => {
    expect(indexSource).toMatch(/<p\s+class="eyebrow desk-only">\{PAGE_COPY\.eyebrow\}<\/p>/);
  });

  it('configures a concise mobile lead and renders mutually exclusive .desk-only / .mobile-only spans inside <p class="lead">', () => {
    const mobileLead = (PAGE_COPY as { leadMobile?: string }).leadMobile?.trim() ?? '';
    expect(mobileLead.length).toBeGreaterThan(0);
    expect(mobileLead.length).toBeLessThan(PAGE_COPY.lead.length);

    const leadMatch = indexSource.match(/<p\s+class="lead">([\s\S]*?)<\/p>/);
    expect(leadMatch, 'expected <p class="lead"> in index.astro').not.toBeNull();
    const leadInner = leadMatch![1];

    expect(leadInner).toContain('<span class="desk-only">{PAGE_COPY.lead}</span>');
    expect(leadInner).toContain('<span class="mobile-only">{mobileLead}</span>');
  });

  it('marks per-card metadata .desk-only, keeps exactly one .card-cta, and adds no wrapper inside <a class="card">', () => {
    const cardMatch = indexSource.match(/<a\s+class="card"[\s\S]*?<\/a>/);
    expect(cardMatch, 'expected <a class="card"> template').not.toBeNull();
    const cardMarkup = cardMatch![0];

    expect(cardMarkup).toContain('class="card-meta desk-only"');
    expect(cardMarkup.match(/class="card-cta"/g)).toHaveLength(1);
    expect(cardMarkup).not.toMatch(/card-top|card-cta-compact/);

    // Original DOM order preserved for desktop parity and natural screen-reader reading order.
    const idxBadge = cardMarkup.indexOf('badge ');
    const idxTitle = cardMarkup.indexOf('class="card-title"');
    const idxBlurb = cardMarkup.indexOf('class="card-blurb"');
    const idxMeta = cardMarkup.indexOf('class="card-meta desk-only"');
    const idxCta = cardMarkup.indexOf('class="card-cta"');
    expect(idxBadge).toBeGreaterThan(-1);
    expect(idxBadge).toBeLessThan(idxTitle);
    expect(idxTitle).toBeLessThan(idxBlurb);
    expect(idxBlurb).toBeLessThan(idxMeta);
    expect(idxMeta).toBeLessThan(idxCta);
  });

  it('renders exactly one mobile-only .cards-meta-strip directly below .cards with 14x14 aria-hidden SVGs', () => {
    const stripMatches = [...indexSource.matchAll(/<p\s+class="cards-meta-strip mobile-only">([\s\S]*?)<\/p>/g)];
    expect(stripMatches, 'expected exactly one .cards-meta-strip.mobile-only').toHaveLength(1);
    const stripInner = stripMatches[0][1];

    expect(stripInner).toContain('Google Meet');
    expect(stripInner).toContain('Approved by me');
    expect(stripInner.match(/<svg\b[^>]*aria-hidden="true"[^>]*width="14"[^>]*height="14"/g)).toHaveLength(2);

    const cardsEndMatch = indexSource.match(/<\/div>\s*<p\s+class="cards-meta-strip mobile-only">/);
    const reasonsIdx = indexSource.indexOf('<section class="reasons">');
    expect(cardsEndMatch).not.toBeNull();
    expect(cardsEndMatch!.index!).toBeLessThan(reasonsIdx);
  });

  it('adds zero client scripts to index.astro', () => {
    expect(indexSource).not.toMatch(/<script\b/i);
  });
});

describe('mobile landing page scoped CSS (global.css)', () => {
  const mediaBlocks = extractMediaBlocks(cssSource);
  const max640Blocks = mediaBlocks.filter((b) => b.query === '(max-width: 640px)').map((b) => b.body);
  const homeMobileBlock = max640Blocks.find((b) => b.includes('body:has(> .home) .site-header')) ?? '';
  const embedMobileBlock = max640Blocks.find((b) => b.includes('body[data-embed="1"] .home')) ?? '';
  const homeDeskVisibilityBlock =
    mediaBlocks.find((b) => b.body.includes('.home .mobile-only'))?.body ?? '';

  it('keeps .desk-only and .home .mobile-only mutually exclusive at 640px, 640.5px, and 641px', () => {
    const deskSelector = /(?:^|[\s,}])(?:\.home\s+)?\.desk-only\s*\{([^}]*)\}/;
    const mobileSelector = /(?:^|[\s,}])(?:\.home\s+)?\.mobile-only\s*\{([^}]*)\}/;

    for (const width of [320, 375, 390, 640]) {
      expect(isHiddenAtWidth(mediaBlocks, deskSelector, width), `desk hidden at ${width}px`).toBe(true);
      expect(isHiddenAtWidth(mediaBlocks, mobileSelector, width), `mobile visible at ${width}px`).toBe(false);
    }
    for (const width of [640.25, 640.5, 640.99, 641, 768, 1440]) {
      expect(isHiddenAtWidth(mediaBlocks, deskSelector, width), `desk visible at ${width}px`).toBe(false);
      expect(isHiddenAtWidth(mediaBlocks, mobileSelector, width), `mobile hidden at ${width}px`).toBe(true);
    }
  });

  it('preserves desktop .card flex-column layout and splits .home out of .done/.prose mobile rule', () => {
    expect(cssSource).toMatch(/\.card\s*\{\s*display:\s*flex;\s*flex-direction:\s*column;\s*gap:\s*14px;\s*padding:\s*28px;/);
    expect(cssSource).not.toContain('.home, .done, .prose');
    expect(homeMobileBlock).toMatch(/\.done,\s*\.prose\s*\{\s*padding-top:\s*48px;\s*\}/);
  });

  it('scopes mobile header compaction strictly to / via body:has(> .home) with safe 200% wrapping and without overriding display', () => {
    expect(homeMobileBlock).toMatch(
      /body:has\(>\s*\.home\)\s*\.site-header\s*\{[^}]*flex-wrap:\s*wrap;[^}]*padding:\s*6px 16px;[^}]*gap:\s*4px 12px;/,
    );
    const headerRule = homeMobileBlock.match(/body:has\(>\s*\.home\)\s*\.site-header\s*\{([^}]*)\}/);
    expect(headerRule).not.toBeNull();
    expect(headerRule![1]).not.toMatch(/\bdisplay\s*:/);

    expect(homeMobileBlock).toMatch(/body:has\(>\s*\.home\)\s*\.brand\s*\{[^}]*min-height:\s*44px;[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/);
    expect(homeMobileBlock).toMatch(/body:has\(>\s*\.home\)\s*\.monogram\s*\{[^}]*width:\s*30px;[^}]*height:\s*30px;/);
    expect(homeMobileBlock).toMatch(/body:has\(>\s*\.home\)\s*\.brand-name\s*\{[^}]*font-size:\s*16px;[^}]*overflow-wrap:\s*anywhere;/);
    expect(homeMobileBlock).toMatch(
      /body:has\(>\s*\.home\)\s*\.site-link\s*\{[^}]*min-height:\s*44px;[^}]*max-width:\s*100%;[^}]*overflow-wrap:\s*anywhere;/,
    );
  });

  it('scopes mobile lead typography to .home .lead and compacts .home hero', () => {
    expect(homeMobileBlock).toMatch(/\.home\s*\{\s*padding:\s*16px 16px 48px;\s*gap:\s*16px;\s*\}/);
    expect(homeMobileBlock).toMatch(/\.home h1\s*\{\s*font-size:\s*27px;\s*line-height:\s*1\.15;\s*\}/);
    expect(homeMobileBlock).toMatch(/\.home \.lead\s*\{\s*font-size:\s*15px;\s*line-height:\s*1\.48;\s*\}/);
    for (const block of max640Blocks) {
      expect(block).not.toMatch(/(^|[{;}\n])\s*\.lead\s*\{/);
    }
  });

  it('uses a wrapping flex layout for mobile .card so CTA drops to its own row at 200% text zoom without overlap', () => {
    expect(homeMobileBlock).toMatch(
      /\.card\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*row;[^}]*flex-wrap:\s*wrap;[^}]*align-items:\s*center;[^}]*column-gap:\s*10px;[^}]*row-gap:\s*8px;[^}]*padding:\s*14px 16px;/,
    );
    expect(homeMobileBlock).not.toContain('display: contents');
    expect(homeMobileBlock).toMatch(/\.card \.badge\s*\{[^}]*order:\s*1;[^}]*flex:\s*0 0 auto;[^}]*align-self:\s*center;/);
    expect(homeMobileBlock).toMatch(
      /\.card \.card-title\s*\{[^}]*order:\s*2;[^}]*flex:\s*1 1 auto;[^}]*min-width:\s*0;[^}]*max-width:\s*100%;[^}]*overflow-wrap:\s*break-word;/,
    );
    expect(homeMobileBlock).toMatch(
      /\.card \.card-cta\s*\{[^}]*order:\s*3;[^}]*flex:\s*0 0 auto;[^}]*margin-top:\s*0;[^}]*padding-top:\s*0;/,
    );
    expect(homeMobileBlock).toMatch(/\.card \.card-blurb\s*\{[^}]*order:\s*4;[^}]*flex:\s*1 1 100%;[^}]*min-width:\s*0;/);
    expect(homeMobileBlock).not.toMatch(/border-radius:/);
  });

  it('styles .cards-meta-strip, compact .reasons/.how, 44px .small-print link, and mobile embed override', () => {
    expect(homeMobileBlock).toMatch(/\.cards-meta-strip\s*\{[^}]*display:\s*flex;[^}]*color:\s*var\(--muted\);/);
    expect(homeMobileBlock).toMatch(/\.cards-meta-strip > span\s*\{[^}]*display:\s*inline-flex;/);
    expect(homeMobileBlock).toMatch(
      /\.home \.small-print a\s*\{[^}]*min-height:\s*44px;[^}]*max-width:\s*100%;[^}]*overflow-wrap:\s*anywhere;/,
    );
    expect(embedMobileBlock).toMatch(/body\[data-embed="1"\] \.home\s*\{\s*padding:\s*14px 16px 24px;\s*gap:\s*14px;\s*\}/);
    expect(embedMobileBlock).toMatch(/body\[data-embed="1"\] \.home h1\s*\{\s*font-size:\s*27px;\s*\}/);
  });

  it('uses CSS custom properties only in the new mobile landing blocks (no hardcoded hex/rgba)', () => {
    expect(homeMobileBlock.length).toBeGreaterThan(0);
    expect(embedMobileBlock.length).toBeGreaterThan(0);
    expect(homeDeskVisibilityBlock.length).toBeGreaterThan(0);
    const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const block of [
      stripComments(homeMobileBlock),
      stripComments(embedMobileBlock),
      stripComments(homeDeskVisibilityBlock),
    ]) {
      expect(block).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(block).not.toMatch(/\brgba?\s*\(/i);
    }
  });
});
