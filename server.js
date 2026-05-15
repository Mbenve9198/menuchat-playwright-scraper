const express = require('express');
const { firefox } = require('playwright');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.SCRAPER_API_KEY || '';

app.use((req, res, next) => {
  if (req.path === '/health') return next();
  if (API_KEY && req.headers['x-api-key'] !== API_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
});

app.get('/health', (_, res) => res.json({ ok: true }));

// Debug: see raw page text for a URL
app.post('/debug', async (req, res) => {
  const { url } = req.body;
  let browser;
  try {
    browser = await firefox.launch({ headless: true });
    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'load', timeout: 45000 });
    try {
      await page.waitForFunction(
        () => document.body.innerText.length > 200,
        { timeout: 12000 }
      );
    } catch (_) {}
    await page.waitForTimeout(4000);
    const text = await page.evaluate(() => document.body.innerText);
    const html = await page.evaluate(() => document.body.innerHTML.slice(0, 3000));
    const allBtns = await page.evaluate(() =>
      Array.from(document.querySelectorAll('button, [role="tab"], [class*="tab"], [class*="macro"]'))
        .map(e => ({ tag: e.tagName, cls: e.className?.slice(0,60), text: e.innerText?.slice(0,30) }))
    );
    await browser.close();
    res.json({ textLength: text.length, text: text.slice(0, 3000), htmlSnippet: html, buttons: allBtns.slice(0, 20) });
  } catch (err) {
    if (browser) await browser.close().catch(() => {});
    res.status(500).json({ error: err.message });
  }
});

app.post('/scrape', async (req, res) => {
  const { url, max_categories = 10 } = req.body;
  if (!url) return res.status(400).json({ error: 'url required' });

  let browser;
  try {
    browser = await firefox.launch({ headless: true });
    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 900 },
      locale: 'it-IT',
    });
    const page = await context.newPage();

    // Load page — don't wait for networkidle (Firebase keeps polling)
    await page.goto(url, { waitUntil: 'load', timeout: 45000 });

    // Wait for actual content: look for price pattern or known menu elements
    try {
      await page.waitForFunction(
        () => document.body.innerText.includes('€') || document.body.innerText.length > 500,
        { timeout: 15000 }
      );
    } catch (_) { /* proceed anyway */ }

    // Extra wait for async rendering
    await page.waitForTimeout(3000);

    // ── Get raw page text to understand structure ──
    const rawText = await page.evaluate(() => document.body.innerText);
    console.log(`Page loaded: ${rawText.length} chars, url=${url}`);
    console.log('First 500:', rawText.slice(0, 500));

    // ── Find nav/tab elements ──
    const navCandidates = await page.evaluate(() => {
      const seen = new Set();
      const results = [];

      // Cast very wide net
      const all = document.querySelectorAll('button, [role="tab"], [role="listitem"], li, a, div, span');
      for (const el of all) {
        const text = (el.innerText || '').trim();
        if (!text || text.length < 2 || text.length > 40) continue;
        if (seen.has(text)) continue;

        // Skip if has children with text (composite element)
        const directText = Array.from(el.childNodes)
          .filter(n => n.nodeType === 3)
          .map(n => n.textContent.trim())
          .join('');
        if (!directText && el.children.length > 2) continue;

        // Must be clickable or look like a nav item
        const cls = (el.className || '').toLowerCase();
        const tag = el.tagName.toLowerCase();
        const isNavLike =
          tag === 'button' ||
          cls.includes('tab') || cls.includes('macro') || cls.includes('categ') ||
          cls.includes('nav') || cls.includes('item') || cls.includes('pill') ||
          el.getAttribute('role') === 'tab';

        if (!isNavLike && tag !== 'button') continue;
        seen.add(text);

        // Get a selector
        const id = el.id ? `#${el.id}` : null;
        const dataAttrs = Array.from(el.attributes)
          .filter(a => a.name.startsWith('data-'))
          .map(a => `[${a.name}="${a.value}"]`)[0];
        const clsSel = cls ? '.' + cls.trim().split(/\s+/)[0] : null;
        const sel = id || dataAttrs || clsSel || tag;

        results.push({ text, sel, tag, cls: cls.slice(0, 60) });
      }
      return results.slice(0, 30);
    });

    console.log('Nav candidates:', JSON.stringify(navCandidates.slice(0, 10)));

    // ── Collect content: start with initial visible content ──
    const categories = [];
    const seenItems = new Set();

    const initialItems = await extractItems(page);
    if (initialItems.length > 0) {
      initialItems.forEach(i => seenItems.add(i.name));
      categories.push({ category: 'initial', items: initialItems });
    }

    // ── Click through nav candidates ──
    for (const nav of navCandidates.slice(0, max_categories)) {
      try {
        await page.evaluate((sel) => {
          // Try to find and click the element
          let el = document.querySelector(sel);
          // If selector fails, find by text content
          if (!el) {
            const all = document.querySelectorAll('button, [role="tab"], li');
            for (const e of all) {
              if (e.innerText?.trim() === sel) { el = e; break; }
            }
          }
          if (el) el.click();
        }, nav.text); // pass text as fallback identifier

        await page.waitForTimeout(1500);

        const items = await extractItems(page);
        const newItems = items.filter(i => !seenItems.has(i.name));

        if (newItems.length > 0) {
          newItems.forEach(i => seenItems.add(i.name));
          categories.push({ category: nav.text, items: newItems });
          console.log(`Category "${nav.text}": ${newItems.length} new items`);
        }
      } catch (e) {
        console.log(`Click failed for "${nav.text}": ${e.message}`);
      }
    }

    // ── Extract all images ──
    const images = await page.evaluate(() => {
      return [...new Set(
        Array.from(document.querySelectorAll('img'))
          .map(i => i.src || i.dataset.src || '')
          .filter(s => s.startsWith('http') && (
            s.includes('cloudinary') || s.includes('cdn') || s.includes('imgix') ||
            /\.(jpg|jpeg|png|webp)(\?|$)/i.test(s)
          ))
      )].slice(0, 60);
    });

    await browser.close();

    const allItems = categories.flatMap(c =>
      c.items.map(i => ({ ...i, category: c.category }))
    );

    res.json({
      success: true,
      url,
      categoriesFound: categories.length,
      totalItems: allItems.length,
      items: allItems,
      images,
    });

  } catch (err) {
    if (browser) await browser.close().catch(() => {});
    console.error('Scrape error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── Extract menu items from current page state ──────────────────────
async function extractItems(page) {
  return page.evaluate(() => {
    const items = [];
    const text = document.body.innerText;
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // Price line: "7.00 €" or "€ 7.00" or "7,00€"
      const priceMatch = line.match(/^([\d]{1,3}[,\.]?\d{0,2})\s*€/) ||
                         line.match(/€\s*([\d]{1,3}[,\.]?\d{0,2})/) ||
                         line.match(/^([\d]{1,3}[,\.]?\d{0,2})\s*euro/i);

      if (priceMatch && i > 0) {
        // Find the name: go backwards to find the previous non-price, non-empty line
        let nameIdx = i - 1;
        while (nameIdx >= 0 && (
          lines[nameIdx].match(/^\d+[,\.]?\d*\s*€/) ||
          lines[nameIdx].match(/categoria/i) ||
          lines[nameIdx].length < 2
        )) nameIdx--;

        if (nameIdx >= 0 && lines[nameIdx].length > 1 && lines[nameIdx].length < 100) {
          const description = (nameIdx + 1 < i) ? lines[nameIdx + 1] : '';
          items.push({
            name: lines[nameIdx],
            price: priceMatch[1].replace(',', '.'),
            description: description.length < 200 ? description : '',
          });
        }
      }
    }

    return items;
  });
}

app.listen(PORT, () => console.log(`Playwright scraper on :${PORT}`));
