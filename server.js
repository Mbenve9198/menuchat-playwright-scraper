const express = require('express');
const { firefox } = require('playwright');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.SCRAPER_API_KEY || '';

// ── Auth middleware ──────────────────────────────────────────────────
app.use((req, res, next) => {
  if (req.path === '/health') return next();
  if (API_KEY && req.headers['x-api-key'] !== API_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
});

app.get('/health', (_, res) => res.json({ ok: true }));

// ── Main scrape endpoint ─────────────────────────────────────────────
app.post('/scrape', async (req, res) => {
  const { url, max_categories = 10, wait_ms = 3000 } = req.body;
  if (!url) return res.status(400).json({ error: 'url required' });

  let browser;
  try {
    browser = await firefox.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 900 },
      locale: 'it-IT',
    });

    const page = await context.newPage();

    await page.goto(url, { waitUntil: 'networkidle', timeout: 45000 });
    await page.waitForTimeout(wait_ms);

    // ── Find category navigation elements ──────────────────────────
    const navCandidates = await page.evaluate(() => {
      const results = [];
      const seen = new Set();

      // Cast wide net: look for elements that look like category tabs
      const selectors = [
        '[class*="macro"]', '[class*="categ"]', '[class*="tab"]:not(input)',
        '[class*="nav"] button', '[class*="nav"] li', '[class*="menu"] li',
        'nav button', 'nav a', 'nav li',
      ];

      for (const sel of selectors) {
        document.querySelectorAll(sel).forEach(el => {
          const text = el.innerText?.trim();
          if (!text || text.length < 2 || text.length > 50) return;
          if (seen.has(text)) return;
          seen.add(text);

          // Generate a stable selector
          const id = el.id ? `#${el.id}` : null;
          const cls = el.className && typeof el.className === 'string'
            ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
            : null;

          results.push({ text, selector: id || cls || sel, tag: el.tagName.toLowerCase() });
        });
        if (results.length > 0) break;
      }

      return results.slice(0, 20);
    });

    // ── Collect content per category ────────────────────────────────
    const categories = [];

    // Always get the initially visible content first
    const initialContent = await extractPageContent(page);
    if (initialContent.items.length > 0) {
      categories.push({ source: 'initial', ...initialContent });
    }

    // Click through nav candidates
    let clicked = 0;
    for (const nav of navCandidates.slice(0, max_categories)) {
      try {
        // Try clicking
        const el = page.locator(nav.selector).first();
        await el.click({ timeout: 3000 });
        await page.waitForTimeout(1200);

        const content = await extractPageContent(page);

        // Only add if different from what we already have
        const existingTexts = categories.flatMap(c => c.items.map(i => i.name));
        const newItems = content.items.filter(i => !existingTexts.includes(i.name));

        if (newItems.length > 0) {
          categories.push({ category: nav.text, ...content, items: newItems });
          clicked++;
        }
      } catch (_) {}
    }

    await browser.close();

    // Flatten all items
    const allItems = categories.flatMap(c => c.items.map(i => ({ ...i, category: c.category || c.source })));
    const allImages = [...new Set(categories.flatMap(c => c.images || []))];

    res.json({
      success: true,
      url,
      categoriesFound: categories.length,
      totalItems: allItems.length,
      items: allItems,
      images: allImages,
      raw: categories,
    });

  } catch (err) {
    if (browser) await browser.close().catch(() => {});
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── Extract structured content from current page state ──────────────
async function extractPageContent(page) {
  return page.evaluate(() => {
    const items = [];
    const images = [];

    // Extract text content
    const text = document.body.innerText;

    // Try to find menu items: look for price patterns near text
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    let currentItem = null;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const priceMatch = line.match(/^([\d,\.]+)\s*€\s*$/) || line.match(/€\s*([\d,\.]+)\s*$/);

      if (priceMatch) {
        // This line is a price — the previous non-empty line is likely the item name
        if (currentItem) {
          currentItem.price = priceMatch[1].replace(',', '.');
          items.push(currentItem);
          currentItem = null;
        }
      } else if (line.length > 2 && line.length < 100 && !line.startsWith('categoria')) {
        currentItem = { name: line, description: lines[i + 1] || '' };
      }
    }

    // Extract image URLs (Cloudinary, CDN)
    document.querySelectorAll('img').forEach(img => {
      const src = img.src || img.dataset.src || '';
      if (src.startsWith('http') && (
        src.includes('cloudinary') || src.includes('cdn') || src.includes('imgix') ||
        /\.(jpg|jpeg|png|webp)(\?|$)/i.test(src)
      )) {
        images.push(src);
      }
    });

    return { items, images: [...new Set(images)].slice(0, 50), rawText: text.slice(0, 5000) };
  });
}

app.listen(PORT, () => console.log(`Playwright scraper listening on :${PORT}`));
