// ═══════════════════════════════════════════════════════════
// catalog-scraper — סורק יומי אוטומטי
// מסרוק 4 אתרי ספקים ומעדכן Cloudflare KV
// ═══════════════════════════════════════════════════════════

const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteer.use(StealthPlugin());
const sleep = ms => new Promise(r => setTimeout(r, ms));
const { scrapeSamsung } = require('./samsung.js');

// ── Cloudflare R2 — אחסון תמונות מוצרים ──
// למה: Railway (ששם רץ comphone-admin) חסום ע"י ה-Cloudflare של סמיקום,
// ולכן לא מצליח למשוך תמונות ישירות מ-semicom.co.il. המחשב הזה כן נגיש
// לסמיקום (אין עליו חסימה), אז הוא מוריד את התמונה בפועל ומעלה אותה
// ל-R2 (אחסון קבצים של Cloudflare) — ומשם Railway יכול למשוך אותה בלי בעיה,
// כי R2 הוא לא semicom.co.il.
const { S3Client, PutObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');
const crypto = require('crypto');

const R2_ACCOUNT_ID = process.env.CF_ACCOUNT_ID || ''; // אותו חשבון Cloudflare כמו ה-KV
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID || '';
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY || '';
const R2_BUCKET_NAME = process.env.R2_BUCKET_NAME || '';
const R2_PUBLIC_URL = 'https://pub-4a01358c90944b36bd21052597d0c34f.r2.dev'; // כתובת הגישה הציבורית של ה-bucket

const r2Configured = () => !!(R2_ACCOUNT_ID && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY && R2_BUCKET_NAME);
const r2Client = r2Configured() ? new S3Client({
  region: 'auto',
  endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
}) : null;

// מפתח קבוע לפי hash של כתובת התמונה המקורית — כך ריצות חוזרות משתמשות
// שוב באותו קובץ ב-R2 במקום להעלות אותו דבר כל יום מחדש.
function r2KeyForImage(imgUrl) {
  const hash = crypto.createHash('sha1').update(imgUrl).digest('hex');
  const ext = (imgUrl.match(/\.(jpg|jpeg|png|webp|gif)(\?|$)/i) || [, 'jpg'])[1].toLowerCase();
  return `semicom/${hash}.${ext}`;
}

async function objectExistsInR2(key) {
  try {
    await r2Client.send(new HeadObjectCommand({ Bucket: R2_BUCKET_NAME, Key: key }));
    return true;
  } catch {
    return false;
  }
}

/**
 * מוריד תמונת מוצר ומעלה אותה ל-R2. מחזיר את הכתובת הציבורית ב-R2,
 * או את הכתובת המקורית כגיבוי אם ההעלאה נכשלה (עדיף מאשר לאבד את התמונה).
 */
async function mirrorImageToR2(imgUrl) {
  if (!imgUrl || !r2Configured()) return imgUrl;
  const key = r2KeyForImage(imgUrl);

  try {
    if (await objectExistsInR2(key)) return `${R2_PUBLIC_URL}/${key}`; // כבר הועלה בעבר — לא מורידים שוב

    const res = await fetch(imgUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        'Accept': 'image/avif,image/webp,image/png,image/jpeg,image/*,*/*;q=0.8',
        'Referer': 'https://www.semicom.co.il/',
      },
    });
    if (!res.ok) return imgUrl;
    const contentType = res.headers.get('content-type') || 'image/jpeg';
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) return imgUrl;

    await r2Client.send(new PutObjectCommand({
      Bucket: R2_BUCKET_NAME, Key: key, Body: buf, ContentType: contentType,
    }));
    return `${R2_PUBLIC_URL}/${key}`;
  } catch (e) {
    console.error(`    ⚠️ R2 upload נכשל עבור ${imgUrl}:`, e.message);
    return imgUrl; // גיבוי: לפחות הכתובת המקורית, גם אם Railway לא יוכל למשוך אותה
  }
}

// ── הגדרות ──
const CF_ACCOUNT_ID = process.env.CF_ACCOUNT_ID;
const CF_KV_NAMESPACE = process.env.CF_KV_NAMESPACE;
const CF_API_TOKEN = process.env.CF_API_TOKEN;

const USD_RATE = 3.65;

// ── זיהוי מוצר ──
function detectType(title) {
  const t = title.toLowerCase();
  if (/notebook|laptop|נייד|lpt|nb |macbook/i.test(t)) return 'נייד';
  if (/aio|all.in.one|הכל.באחד/i.test(t)) return 'AIO';
  if (/workstation|תחנת.עבודה/i.test(t)) return 'תחנת עבודה';
  if (/desktop|נייח|tower|mini.pc|mff|sff/i.test(t)) return 'נייח';
  return 'נייח';
}

function detectBrand(title) {
  const brands = ['HP','Dell','ASUS','Apple','Lenovo','MSI','Acer','Samsung','Toshiba','LG','Microsoft','Gigabyte'];
  const t = title.toUpperCase();
  return brands.find(b => t.includes(b.toUpperCase())) || '';
}

function extractSpecs(title) {
  const t = title.toUpperCase();
  const ram = (t.match(/(\d+)GB\s*(RAM|DDR)/i) || t.match(/(\d+)G\s+RAM/i) || [])[1];
  const storage = (t.match(/(\d+(?:TB|GB))\s*(?:SSD|NVME|HDD|EMMC)/i) || [])[0];
  const cpu = (t.match(/(?:CORE\s+)?I[3579]-?\d{4,5}[A-Z]*/i) ||
               t.match(/ULTRA\s+[579]\s*\d{3}/i) ||
               t.match(/RYZEN\s+[3579]/i) ||
               t.match(/CELERON|PENTIUM|ATOM|N\d{4}/i) || [])[0];
  const gpu = (t.match(/RTX\s*\d{4}(?:\s*TI)?/i) ||
               t.match(/GTX\s*\d{4}/i) ||
               t.match(/RADEON\s+\w+/i) || [])[0];
  return { ram: ram ? ram+'GB' : '', storage: storage || '', cpu: cpu || '', gpu: gpu || '' };
}

function parsePrice(priceStr) {
  if (!priceStr) return 0;
  const clean = priceStr.replace(/[^\d.]/g, '');
  const num = parseFloat(clean);
  if (!num) return 0;
  // Dollar sign → convert to ILS
  if (priceStr.includes('$')) return Math.round(num * USD_RATE);
  return Math.round(num);
}

// ══════════════════════════════════════════
// SCRAPER 1: C-Data (via HTTP fetch — bypass WAF)
// ══════════════════════════════════════════
async function scrapeCData(page) {
  console.log('🔍 Scraping C-Data...');
  const products = [];

  try {
    // Login via direct HTTP POST (bypass Puppeteer WAF block)
    const loginResponse = await page.goto('https://reseller.c-data.co.il/Login', { waitUntil: 'load', timeout: 30000 });

    // האתר כנראה מבוסס Angular ישן — ה-HTML הראשוני נטען מיד, אבל הטופס
    // בפועל מצטייר רק אחרי שה-JS מסיים לרוץ. sleep(3000) קבוע לא תמיד
    // מספיק (וגם מבזבז זמן כשזה כן מהיר). מחכים בפועל עד שהשדה מופיע,
    // עד 15 שניות, לפני שמוותרים.
    const emailFound = await page.waitForSelector('#Email', { timeout: 15000 }).then(() => true).catch(() => false);
    console.log('    #Email found:', !!emailFound);

    if (!emailFound) {
      // אבחון: מה בדיוק חזר מהשרת בפועל, כדי להבין אם זו חסימת WAF/
      // Cloudflare אמיתית, בעיית timing, או שהעמוד פשוט השתנה. אותה
      // גישה כמו האבחון שהיה לנו ב-scrapeSemicomCategory.
      try {
        const diag = await page.evaluate(() => ({
          title: document.title,
          bodyLen: document.body ? document.body.innerText.length : 0,
          bodySnippet: document.body ? document.body.innerText.slice(0, 400).replace(/\s+/g, ' ') : '',
          hasCloudflareChallenge: /just a moment|checking your browser|cf-browser-verification|attention required/i.test(document.body ? document.body.innerText : ''),
          hasEmailAnywhere: !!document.querySelector('[id*="mail" i], [name*="mail" i], input[type="email"]'),
          inputCount: document.querySelectorAll('input').length,
        }));
        console.log('  🩺 אבחון C-Data:');
        console.log('     HTTP status:', loginResponse ? loginResponse.status() : 'אין תגובה');
        console.log('     כותרת הדף:', diag.title);
        console.log('     חשד לאתגר Cloudflare:', diag.hasCloudflareChallenge);
        console.log('     יש שדה עם "mail" בשם/id בדף (בכל תבנית):', diag.hasEmailAnywhere);
        console.log('     סה"כ שדות input בדף:', diag.inputCount);
        console.log('     אורך טקסט הגוף:', diag.bodyLen);
        console.log('     תחילת הטקסט:', diag.bodySnippet);
      } catch (e) {
        console.log('  🩺 אבחון נכשל:', e.message);
      }
      console.log('  ⚠️ C-Data: #Email לא נמצא — ראו אבחון למעלה, ייתכן שזו לא בהכרח חסימת WAF');
      return products;
    }

    await page.click('#Email');
    await page.type('#Email', process.env.SCRAPER_USER || '');
    await page.click('#Password');
    await page.type('#Password', process.env.CDATA_PASS || '');
    await page.click('button.login-button');
    await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 15000 }).catch(()=>{});
    await sleep(2000);

    console.log('  ✅ C-Data logged in, URL:', page.url());

    const categories = [
      { url: 'https://reseller.c-data.co.il/laptops', type: 'נייד' },
      { url: 'https://reseller.c-data.co.il/asus-laptops', type: 'נייד' },
      { url: 'https://reseller.c-data.co.il/hp-laptops', type: 'נייד' },
      { url: 'https://reseller.c-data.co.il/dell-laptops', type: 'נייד' },
      { url: 'https://reseller.c-data.co.il/cameras-2#/pageSize=48&viewMode=grid&orderBy=15&pageNumber=1', type: 'מצלמות' },
    ];

    for (const cat of categories) {
      let page_num = 1;
      let has_more = true;

      while (has_more) {
        // רוב הקטגוריות: ?page=N בסוף ה-URL. קטגוריית המצלמות היא אתר
        // מבוסס hash-routing (#/pageSize=...&pageNumber=N) — שם צריך
        // להחליף את pageNumber= בתוך ה-hash עצמו, לא להוסיף ?page=.
        const url = page_num === 1
          ? cat.url
          : (/pageNumber=\d+/.test(cat.url)
              ? cat.url.replace(/pageNumber=\d+/, 'pageNumber=' + page_num)
              : `${cat.url}?page=${page_num}`);
        await page.goto(url, { waitUntil: 'networkidle2' });
        await sleep(2000);

        const itemCount = await page.evaluate(() => document.querySelectorAll('.product-item').length);
        console.log(`    C-Data ${cat.url.split('/').pop()} page ${page_num}: ${itemCount} items`);

        const items = await page.evaluate(() => {
          return [...document.querySelectorAll('.product-item')].map(el => ({
            title: el.querySelector('.product-title a')?.textContent?.trim() || '',
            price: el.querySelector('span.actual-price')?.textContent?.trim() || '',
            img: el.querySelector('img.product-image')?.src || '',
            url: el.querySelector('.product-title a')?.href || '',
            stock: el.querySelector('.stock span.value')?.className || '',
            sku: el.querySelector('.sku')?.textContent?.trim() || '',
          })).filter(p => p.title);
        });

        for (const item of items) {
          const specs = extractSpecs(item.title);
          const stock = item.stock.includes('green') ? 'זמין' :
                        item.stock.includes('red') ? 'אזל' : 'מלאי בדרך';
          products.push({
            title: item.title,
            price: item.price.startsWith('$') ? item.price : `$${item.price}`,
            priceNum: parsePrice(item.price),
            img: item.img,
            url: item.url,
            type: cat.type || detectType(item.title),
            supplier: 'C-Data',
            brand: detectBrand(item.title),
            stock,
            ...specs,
          });
        }

        const hasNext = await page.$('.pager .next-page, .pager a[rel="next"]');
        has_more = !!hasNext && items.length > 0;
        page_num++;
        if (page_num > 10) break;
        await sleep(1000);
      }
    }
  } catch (e) {
    console.error('  ❌ C-Data error:', e.message);
  }

  console.log(`  ✅ C-Data: ${products.length} products`);
  return products;
}

// ══════════════════════════════════════════
// SCRAPER 2: Morlevi
// ══════════════════════════════════════════
async function scrapeMorelevi(page) {
  console.log('🔍 Scraping Morlevi...');
  const products = [];

  try {
    // Step 1: Get login token via API
    // Morlevi - login via modal popup
    await page.goto('https://www.morlevi.co.il', { waitUntil: 'networkidle2' });
    await sleep(2000);

    // Click login button to open modal
    const loginBtn = await page.$('a[href*="login"], button[data-target*="login"], .login-btn, a.nav-link[href*="login"]');
    if (loginBtn) {
      await loginBtn.click();
      await sleep(1500);
    } else {
      // Try finding by text
      await page.evaluate(() => {
        const links = [...document.querySelectorAll('a, button')];
        const btn = links.find(l => l.textContent.trim().includes('התחבר') || l.textContent.toLowerCase().includes('login'));
        if (btn) btn.click();
      });
      await sleep(1500);
    }

    // Fill modal form
    await page.waitForSelector('#email', { timeout: 5000 }).catch(()=>{});
    await page.type('#email', process.env.SCRAPER_USER || '');
    await page.type('#Password', process.env.MORLEVI_PASS || '');
    await page.click('button[type="submit"].btn-primary');
    await sleep(3000);

    const afterUrl = page.url();
    console.log('    Morlevi URL after login:', afterUrl);
    await sleep(2000);

    const categories = [
      { url: 'https://www.morlevi.co.il/Cat/195', type: 'נייד' },
      { url: 'https://www.morlevi.co.il/Cat/4', type: 'נייח' },
      { url: 'https://www.morlevi.co.il/Cat/201', type: 'AIO' },
    ];

    for (const cat of categories) {
      let page_num = 1;
      let has_more = true;

      while (has_more) {
        const url = page_num === 1 ? cat.url : `${cat.url}?page=${page_num}`;
        await page.goto(url, { waitUntil: 'networkidle2' });
        await sleep(2000);

        const items = await page.evaluate(() => {
          return [...document.querySelectorAll('div.product-thumb')].map(el => {
            const wrap = el.closest('[class*="col"]') || el.parentElement;
            return {
              title: wrap?.querySelector('h5.title, h5, h2')?.textContent?.trim() || '',
              price: wrap?.querySelector('small.price, .price')?.textContent?.trim() || '',
              img: (() => { const src = el.querySelector('a#mainpic img, .product-thumb img, img.img-fluid')?.src || ''; return src.startsWith('/') ? 'https://www.morlevi.co.il' + src : src; })(),
              url: wrap?.querySelector('a[href*="/product/"]')?.href || '',
              stock: wrap?.querySelector('.stockMsg')?.className || '',
            };
          }).filter(p => p.title && p.title.length > 3 && !p.title.includes('מק"ט'));
        });

        console.log(`    Morlevi ${cat.url.split('/').pop()} page ${page_num}: ${items.length} products`);

        for (const item of items) {
          if (!item.title) continue;
          const specs = extractSpecs(item.title);
          // stockMsg classes: green=זמין, red=אזל, yellow=מוגבל
          const stockClass = item.stock.toLowerCase();
          const stock = stockClass.includes('red') ? 'אזל' :
                        stockClass.includes('green') ? 'זמין' :
                        stockClass.includes('yellow') ? 'מוגבל' : '';
          if (stock === 'אזל') continue; // דלג על מוצרים שאזלו
          products.push({
            title: item.title,
            price: item.price || '',
            priceNum: parsePrice(item.price),
            img: item.img,
            url: item.url,
            type: cat.type,
            supplier: 'Morlevi',
            brand: detectBrand(item.title),
            stock,
            ...specs,
          });
        }

        const hasNext = await page.$('nav a[aria-label="Next"], .next-page, a[rel="next"]');
        has_more = !!hasNext && items.length > 0;
        page_num++;
        if (page_num > 10) break;
        await sleep(1500);
      }
    }
  } catch (e) {
    console.error('  ❌ Morlevi error:', e.message);
  }

  console.log(`  ✅ Morlevi: ${products.length} products`);
  return products;
}

// ══════════════════════════════════════════
// SCRAPER 3: Amtel
// ══════════════════════════════════════════
async function scrapeAmtel(page) {
  console.log('🔍 Scraping Amtel...');
  const products = [];

  try {
    await page.goto('https://www.amtel.co.il/customer_login', { waitUntil: 'networkidle2' });
    await sleep(2000);
    await page.waitForSelector('#customer_session_username', { timeout: 10000 });
    await page.type('#customer_session_username', process.env.SCRAPER_USER || '');
    await page.type('#customer_session_password', process.env.AMTEL_PASS || '');
    // Submit via form (link submits to /customer_sessions)
    await page.evaluate(() => {
      const form = document.querySelector('form[action*="customer_session"]');
      if (form) form.submit();
    });
    await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 15000 }).catch(()=>{});
    await sleep(2000);
    console.log('  ✅ Amtel logged in, URL:', page.url());

    const categories = [
      'https://www.amtel.co.il/90097-מחשבים-ניידים',
      'https://www.amtel.co.il/90098-מחשבים-נייחים',
      'https://www.amtel.co.il/90099-מחשבים-הכל-באחד',
    ];

    for (const catUrl of categories) {
      let pageNum = 1;
      let hasMore = true;

      while (hasMore) {
        const url = pageNum === 1 ? catUrl : `${catUrl}?page=${pageNum}`;
        await page.goto(url, { waitUntil: 'networkidle2' });
        await sleep(2000);

        const items = await page.evaluate(() => {
          return [...document.querySelectorAll('.layout_list_item')].map(el => ({
            title: el.querySelector('.list_item_title_with_brand, .list_item_title')?.textContent?.trim() || '',
            price: el.querySelector('.list_item_show_price')?.textContent?.trim() || '',
            img: el.querySelector('.list_item_image img, img')?.src || '',
            url: el.querySelector('a')?.href || '',
            stock: el.querySelector('[class*="stock"], [class*="avail"]')?.textContent?.trim() || 'זמין',
          })).filter(p => p.title);
        });

        console.log(`    Amtel ${catUrl.split('/').pop()} page ${pageNum}: ${items.length} products`);
        if (items.length === 0) break;

        for (const item of items) {
          products.push({
            title: item.title,
            price: item.price,
            priceNum: parsePrice(item.price),
            img: item.img,
            url: item.url,
            type: detectType(item.title),
            supplier: 'Amtel',
            brand: detectBrand(item.title),
            stock: item.stock.includes('אזל') ? 'אזל' : 'זמין',
            ...extractSpecs(item.title),
          });
        }

        const hasNext = await page.$('div.pagination a.next_page');
        hasMore = !!hasNext;
        pageNum++;
        if (pageNum > 20) break;
        await sleep(1000);
      }
    }
  } catch (e) {
    console.error('  ❌ Amtel error:', e.message);
  }

  console.log(`  ✅ Amtel: ${products.length} products`);
  return products;
}

// ══════════════════════════════════════════
// SCRAPER 4: Techno Rezef (Shopify)
// ══════════════════════════════════════════
async function scrapeTechnoRezef(page) {
  console.log('🔍 Scraping Techno Rezef...');
  const products = [];

  try {
    await page.goto('https://techno-rezef.com/account/login', { waitUntil: 'networkidle2' });
    await sleep(2000);
    await sleep(3000);
    await page.waitForSelector('#customer-email', { timeout: 20000 });
    await page.type('#customer-email', process.env.SCRAPER_USER || '');
    await page.type('#customer-password', process.env.TECHNO_PASS || '');
    await page.click('button.btn--primary');
    await sleep(4000);
    // Wait for redirect to /account
    await page.waitForFunction(() => !window.location.href.includes('/account/login'), { timeout: 15000 }).catch(()=>{});
    await sleep(1000);
    console.log('  ✅ Techno logged in, URL:', page.url());

    const categories = [
      { url: 'https://techno-rezef.com/collections/all', type: null },
    ];

    for (const cat of categories) {
      let pageNum = 1;
      let hasMore = true;

      while (hasMore) {
        const url = `${cat.url}?page=${pageNum}`;
        await page.goto(url, { waitUntil: 'networkidle2' });
        await sleep(2000);

        const items = await page.evaluate(() => {
          return [...document.querySelectorAll('.product-item, .grid__item, .card-wrapper, [class*="product"]')]
            .filter(el => el.querySelector('h2, h3, .card__heading'))
            .map(el => ({
              title: el.querySelector('h2, h3, .card__heading, .product-item__title')?.textContent?.trim() || '',
              price: el.querySelector('.price, .price__regular, [class*="price"]')?.textContent?.trim() || '',
              img: el.querySelector('img')?.src || '',
              url: (() => { const a = el.querySelector('a'); return a ? 'https://techno-rezef.com' + a.getAttribute('href') : ''; })(),
              inStock: !el.querySelector('[class*="sold-out"], [class*="unavailable"]'),
            })).filter(p => p.title);
        });

        console.log(`    Techno page ${pageNum}: ${items.length} products`);
        if (items.length === 0) break;

        for (const item of items) {
          products.push({
            title: item.title,
            price: item.price,
            priceNum: parsePrice(item.price),
            img: item.img,
            url: item.url,
            type: cat.type || detectType(item.title),
            supplier: 'Techno-Rezef',
            brand: detectBrand(item.title),
            stock: item.inStock ? 'זמין' : 'אזל',
            ...extractSpecs(item.title),
          });
        }

        // Shopify stops returning items when page exceeds total
        pageNum++;
        if (pageNum > 50) break;
        await sleep(1000);
      }
    }
  } catch (e) {
    console.error('  ❌ Techno Rezef error:', e.message);
  }

  console.log(`  ✅ Techno Rezef: ${products.length} products`);
  return products;
}

// ══════════════════════════════════════════
// SCRAPER 5: Atomic Online
// ══════════════════════════════════════════
async function scrapeAtomic(page) {
  console.log('🔍 Scraping Atomic...');
  const products = [];

  try {
    await page.goto('https://atomiconline.co.il/login', { waitUntil: 'networkidle2' });
    await sleep(2000);

    const emailInput = await page.$('input[type="email"], input[name="email"], input[placeholder*="mail"]');
    if (emailInput) await emailInput.type(process.env.SCRAPER_USER);
    const passInput = await page.$('input[type="password"]');
    if (passInput) await passInput.type(process.env.ATOMIC_PASS || '');

    const submitBtn = await page.$('button[type="submit"]');
    if (submitBtn) { await submitBtn.click(); await page.waitForNavigation({ waitUntil: 'networkidle2' }); }
    console.log('  ✅ Atomic logged in');

    const categories = [
      { url: 'https://atomiconline.co.il/categories/laptops', type: 'נייד' },
      { url: 'https://atomiconline.co.il/categories/desktops', type: 'נייח' },
    ];

    for (const cat of categories) {
      await page.goto(cat.url, { waitUntil: 'networkidle2' });
      await sleep(3000);

      // Load more products
      for (let i = 0; i < 5; i++) {
        const clicked = await page.evaluate(() => {
          const btn = [...document.querySelectorAll('button')].find(b =>
            b.textContent.includes('טען עוד') || b.textContent.toLowerCase().includes('load more'));
          if (btn) { btn.click(); return true; }
          return false;
        });
        if (!clicked) break;
        await sleep(2000);
      }
      const items = await page.evaluate(() => {
        return [...document.querySelectorAll('a[href*="/products/"]')].map(el => ({
          title: el.querySelector('p.line-clamp-3, p.font-medium')?.textContent?.trim() || '',
          price: (() => { for(const s of el.querySelectorAll('span')) { if(s.textContent.includes('₪')||s.textContent.includes('$')) return s.textContent.trim(); } return ''; })(),
          img: el.querySelector('img')?.src || '',
          url: el.href || '',
          stock: el.querySelector('.badge-clearance') ? 'חיסול' : 'זמין',
        }));
      });

      for (const item of items) {
        if (!item.title) continue;
        const specs = extractSpecs(item.title);
        products.push({
          title: item.title,
          price: item.price,
          priceNum: parsePrice(item.price),
          img: item.img,
          url: item.url,
          type: cat.type,
          supplier: 'Atomic',
          brand: detectBrand(item.title),
          stock: item.stock,
          ...specs,
        });
      }
    }
  } catch (e) {
    console.error('  ❌ Atomic error:', e.message);
  }

  console.log(`  ✅ Atomic: ${products.length} products`);
  return products;
}

// ══════════════════════════════════════════
// SCRAPER: Semicom (Magento) — כל האתר, מסודר לפי קטגוריות + 30% רווח
//
// לא נדרשת התחברות. מאתר את כל הקטגוריות מתפריט הניווט הראשי
// (ולא רק appliances/tools כמו קודם), וסורק כל קטגוריה בנפרד -
// כך שסדר המוצרים ב-KV הולך קטגוריה-קטגוריה, לפי סדר התפריט של סמיקום.
// לכל מוצר מתווסף שדה category. המחיר מחושב מ-data-price-amount
// (attribute מדויק של Magento) בתוספת 30% רווח.
// ══════════════════════════════════════════
// שימו לב: אין כאן תוספת רווח בכוונה. המחיר שנשמר כאן הוא מחיר הספק הגולמי
// (ישירות מ-data-price-amount). הרווח מחושב במקום מרוכז אחד — ב-sync.js
// של comphone-admin — בדיוק כמו אצל אטומיק, כדי שיהיה ניתן לשנות אותו
// מהגדרות בלי לגעת בסורק או לחכות לריצה הבאה.

// רשימת קטגוריות קבועה — חולצה ישירות מה-HTML האמיתי של תפריט הניווט
// (semicom.co.il). לא מתגלה דינמית מהאתר בזמן ריצה, כי GitHub Actions
// נחסם ע"י הגנת הבוטים של האתר כשניסינו לגשת לדף הבית ולקרוא את הניווט
// משם. במקום זה, אנחנו נכנסים ישירות לכל קטגוריה. אם סמיקום ישנו את
// מבנה הקטגוריות באתר, יש לעדכן את הרשימה הזו בהתאם (ולוודא URL-ים חדשים).
const SEMICOM_CATEGORIES = [
  { url: 'https://www.semicom.co.il/outlet', name: '!SALE' },
  { url: 'https://www.semicom.co.il/outlet/wqvei-tqrh', name: 'תאורה' },
  { url: 'https://www.semicom.co.il/outlet/mvcri-hwml-lmtbh', name: 'מוצרי חשמל' },
  { url: 'https://www.semicom.co.il/outlet/svllvt-vmtenim', name: 'אביזרי חשמל' },
  { url: 'https://www.semicom.co.il/outlet/brzim-vabizri-ambtih', name: 'אביזרי אמבטיה' },
  { url: 'https://www.semicom.co.il/outlet/mvcri-hvrp', name: 'מוצרים עונתיים' },
  { url: 'https://www.semicom.co.il/outlet/kli-ebvdh-vginvn', name: 'כלי עבודה וגינון' },
  { url: 'https://www.semicom.co.il/appliances', name: 'מוצרי חשמל' },
  { url: 'https://www.semicom.co.il/appliances/kitchen-appliances', name: 'מוצרי חשמל למטבח' },
  { url: 'https://www.semicom.co.il/appliances/kitchen-appliances/blenders', name: 'בלנדרים' },
  { url: 'https://www.semicom.co.il/appliances/kitchen-appliances/toaster-oven', name: 'טוסטרי אובן' },
  { url: 'https://www.semicom.co.il/appliances/kitchen-appliances/pressing-toaster', name: 'טוסטר לחיצה' },
  { url: 'https://www.semicom.co.il/appliances/kitchen-appliances/gas-stoves', name: 'כיריים גז ואינדוקציה' },
  { url: 'https://www.semicom.co.il/appliances/kitchen-appliances/stove-and-hotplates', name: 'כיריים ופלטות חשמליות' },
  { url: 'https://www.semicom.co.il/appliances/kitchen-appliances/tanor-afia', name: 'תנורי אפייה' },
  { url: 'https://www.semicom.co.il/appliances/kitchen-appliances/meham-from-shabbat', name: 'מיחמים לשבת' },
  { url: 'https://www.semicom.co.il/appliances/kitchen-appliances/microwaves', name: 'מיקרוגלים' },
  { url: 'https://www.semicom.co.il/appliances/kitchen-appliances/food-processors-and-mixers', name: 'מעבדי מזון ומיקסרים' },
  { url: 'https://www.semicom.co.il/appliances/kitchen-appliances/toast', name: 'מצנמים' },
  { url: 'https://www.semicom.co.il/appliances/kitchen-appliances/milk-frother', name: 'מקציפי חלב' },
  { url: 'https://www.semicom.co.il/appliances/kitchen-appliances/refrigerators', name: 'מקררים' },
  { url: 'https://www.semicom.co.il/appliances/kitchen-appliances/mqpiaim', name: 'מקפיאים' },
  { url: 'https://www.semicom.co.il/appliances/kitchen-appliances/electric-pots-and-chips', name: 'סירים חשמליים וצ\'יפסרים' },
  { url: 'https://www.semicom.co.il/appliances/kitchen-appliances/electric-kettles', name: 'קומקומים חשמליים' },
  { url: 'https://www.semicom.co.il/appliances/kitchen-appliances/vegetable-choppers', name: 'קוצצי ירקות' },
  { url: 'https://www.semicom.co.il/appliances/kitchen-appliances/to-the-kitchen', name: 'שונות למטבח' },
  { url: 'https://www.semicom.co.il/appliances/kitchen-appliances/mdihi-kalim', name: 'מדיחי כלים' },
  { url: 'https://www.semicom.co.il/appliances/home-phones', name: 'טלפונים ביתיים' },
  { url: 'https://www.semicom.co.il/appliances/fans', name: 'מאווררים לבית' },
  { url: 'https://www.semicom.co.il/appliances/irons', name: 'מגהצים' },
  { url: 'https://www.semicom.co.il/appliances/beauty-and-grooming-products', name: 'מוצרי יופי וטיפוח' },
  { url: 'https://www.semicom.co.il/appliances/tv-converters', name: 'ממירי טלוויזיה' },
  { url: 'https://www.semicom.co.il/appliances/insects-killer', name: 'קטלנים' },
  { url: 'https://www.semicom.co.il/appliances/human-weight', name: 'משקל אדם' },
  { url: 'https://www.semicom.co.il/appliances/vacuum-cleaners', name: 'שואבי אבק' },
  { url: 'https://www.semicom.co.il/appliances/remote', name: 'שלטים' },
  { url: 'https://www.semicom.co.il/appliances/heaters-and-hsprinklers', name: 'תנורים ומפזרי חום' },
  { url: 'https://www.semicom.co.il/appliances/washing-machines-and-dryers', name: 'מכונות כביסה ומייבשים' },
  { url: 'https://www.semicom.co.il/appliances/stanley-grills', name: 'מוצרי STANLEY' },
  { url: 'https://www.semicom.co.il/appliances/mvcri-fratelli', name: 'מוצרי FRATELLI' },
  { url: 'https://www.semicom.co.il/appliances/mvcri-fratelli/tnvrim-bild-ain', name: 'תנורים בנויים / תנורים משולבים' },
  { url: 'https://www.semicom.co.il/appliances/mvcri-fratelli/qvlti-adim', name: 'קולטי אדים' },
  { url: 'https://www.semicom.co.il/appliances/mvcri-fratelli/mmqrri-iinvt', name: 'מקררי יינות' },
  { url: 'https://www.semicom.co.il/appliances/mvcri-fratelli/kiriim-gz-aindvqcih', name: 'כיריים גז/אינדוקציה' },
  { url: 'https://www.semicom.co.il/mcbrim-vsollot', name: 'מצברים וסוללות' },
  { url: 'https://www.semicom.co.il/mcbrim-vsollot/alkaline-gp-batteries', name: 'סוללות אלקליין GP' },
  { url: 'https://www.semicom.co.il/mcbrim-vsollot/button-batteries-and-for-hearing-aids', name: 'סוללות כפתור וסוללות למכשירי שמיעה' },
  { url: 'https://www.semicom.co.il/mcbrim-vsollot/tadiran-batteries', name: 'סוללות תדיראן' },
  { url: 'https://www.semicom.co.il/mcbrim-vsollot/lithium-batteries', name: 'סוללות ליתיום' },
  { url: 'https://www.semicom.co.il/mcbrim-vsollot/chargers-and-batteries-gp', name: 'מטענים וסוללות נטענות' },
  { url: 'https://www.semicom.co.il/mcbrim-vsollot/voltage-converters', name: 'ממירי מתח' },
  { url: 'https://www.semicom.co.il/mcbrim-vsollot/boster', name: 'בוסטרים לרכב' },
  { url: 'https://www.semicom.co.il/mcbrim-vsollot/amdt-tena-rhv-hsmli', name: 'עמדת טעינה לרכב חשמלי' },
  { url: 'https://www.semicom.co.il/mcbrim-vsollot/enrgia', name: 'מערכת אגירת אנרגיה' },
  { url: 'https://www.semicom.co.il/garden', name: 'גינה וגינון' },
  { url: 'https://www.semicom.co.il/garden/grniqim', name: 'גרניקים' },
  { url: 'https://www.semicom.co.il/garden/parasols', name: 'שמשיות' },
  { url: 'https://www.semicom.co.il/garden/mcnni-avvir', name: 'מצנני אוויר' },
  { url: 'https://www.semicom.co.il/garden/gas-grills-and-ovens', name: 'גרילים גז' },
  { url: 'https://www.semicom.co.il/garden/cinvrvt-hwqiih', name: 'צינורות השקיה ומחברים' },
  { url: 'https://www.semicom.co.il/garden/kli-gnvn', name: 'כלי גנון' },
  { url: 'https://www.semicom.co.il/garden/kli-gnvn/gvzmi-gdr', name: 'גוזמי גדר' },
  { url: 'https://www.semicom.co.il/garden/kli-gnvn/kli-ginvn-idniim', name: 'כלי גינון ידניים' },
  { url: 'https://www.semicom.co.il/garden/kli-gnvn/mkshvt-dwa', name: 'מכסחות דשא' },
  { url: 'https://www.semicom.co.il/garden/kli-gnvn/msvri-wrwrt', name: 'מסורי שרשרת' },
  { url: 'https://www.semicom.co.il/garden/kli-gnvn/mpvhim-vwvabi-elim', name: 'מפוחים ושואבי עלים' },
  { url: 'https://www.semicom.co.il/garden/kli-gnvn/hrmwim-hwmliim-vabizrim', name: 'חרמשים חשמליים ואביזרים' },
  { url: 'https://www.semicom.co.il/garden/rwtvt-cl', name: 'רשתות צל ואוהלים' },
  { url: 'https://www.semicom.co.il/garden/solhan-vkisa', name: 'שולחנות וכיסאות' },
  { url: 'https://www.semicom.co.il/ceiling-fans', name: 'מאווררים' },
  { url: 'https://www.semicom.co.il/ceiling-fans/ceiling-fan', name: 'מאוורר תקרה' },
  { url: 'https://www.semicom.co.il/ceiling-fans/ceiling-fan-for-room', name: 'מאוורר תקרה לחדר' },
  { url: 'https://www.semicom.co.il/ceiling-fans/ceiling-fan-for-living-room', name: 'מאוורר תקרה לסלון' },
  { url: 'https://www.semicom.co.il/ceiling-fans/ceiling-fan-for-pergola', name: 'מאוורר תקרה לפרגולה' },
  { url: 'https://www.semicom.co.il/ceiling-fans/atkna-mavrr-tikra', name: 'התקנת מאווררי תקרה' },
  { url: 'https://www.semicom.co.il/ceiling-fans/mgvvn-mavvrri-tqrh', name: 'SALE מאווררי תקרה' },
  { url: 'https://www.semicom.co.il/ceiling-fans/standing-fan', name: 'מאווררי עמוד וקיר' },
  { url: 'https://www.semicom.co.il/ceiling-fans/air-coolers', name: 'מצנני אוויר' },
  { url: 'https://www.semicom.co.il/ceiling-fans/mavvrrim-tewiitiim', name: 'מאווררי תקרה תעשייתיים' },
  { url: 'https://www.semicom.co.il/tools', name: 'כלי עבודה' },
  { url: 'https://www.semicom.co.il/tools/power-tools', name: 'כלי עבודה חשמליים' },
  { url: 'https://www.semicom.co.il/tools/power-tools/mavregot-ve-mikdachot', name: 'מברגות ומקדחות' },
  { url: 'https://www.semicom.co.il/tools/power-tools/patishonim', name: 'פטישונים' },
  { url: 'https://www.semicom.co.il/tools/power-tools/meshazot', name: 'משחזות' },
  { url: 'https://www.semicom.co.il/tools/power-tools/masorim', name: 'מסורים' },
  { url: 'https://www.semicom.co.il/tools/power-tools/multitool-ve-kelim-rav-tachlitiyim', name: 'מולטיטול וכלים רב-תכליתיים' },
  { url: 'https://www.semicom.co.il/tools/power-tools/maltashot', name: 'מלטשות' },
  { url: 'https://www.semicom.co.il/tools/power-tools/generatorim', name: 'גנרטורים' },
  { url: 'https://www.semicom.co.il/tools/power-tools/kompresorim', name: 'קומפרסורים' },
  { url: 'https://www.semicom.co.il/tools/power-tools/knanot-harama', name: 'כננות הרמה' },
  { url: 'https://www.semicom.co.il/tools/power-tools/stim-ve-kitim', name: 'סטים וקיטים' },
  { url: 'https://www.semicom.co.il/tools/power-tools/solalot-ve-metaanim', name: 'סוללות ומטענים' },
  { url: 'https://www.semicom.co.il/tools/klei-ginun', name: 'כלי גינון' },
  { url: 'https://www.semicom.co.il/tools/klei-ginun/mefuchim-ve-shoavei-alim', name: 'מפוחים ושואבי עלים' },
  { url: 'https://www.semicom.co.il/tools/klei-ginun/mechasot-deshe', name: 'מכסחות דשא' },
  { url: 'https://www.semicom.co.il/tools/klei-ginun/mesorei-sharsheret', name: 'מסורי שרשרת' },
  { url: 'https://www.semicom.co.il/tools/klei-ginun/harmashim-hashmaliim', name: 'חרמשים חשמליים' },
  { url: 'https://www.semicom.co.il/tools/klei-ginun/gozmei-geder', name: 'גוזמי גדר' },
  { url: 'https://www.semicom.co.il/tools/klei-ginun/washing-machines', name: 'מכונות שטיפה' },
  { url: 'https://www.semicom.co.il/tools/klei-ginun/tziyud-ginun-ve-avizarim', name: 'ציוד גינון ואביזרים' },
  { url: 'https://www.semicom.co.il/tools/hand-tools', name: 'כלי עבודה ידניים' },
  { url: 'https://www.semicom.co.il/tools/hand-tools/work-pistols', name: 'אקדחי עבודה' },
  { url: 'https://www.semicom.co.il/tools/hand-tools/golf-wires', name: 'גולפי חוטים' },
  { url: 'https://www.semicom.co.il/tools/hand-tools/measuring-tools', name: 'כלי מדידה' },
  { url: 'https://www.semicom.co.il/tools/hand-tools/screwdrivers', name: 'מברגים' },
  { url: 'https://www.semicom.co.il/tools/hand-tools/power-tools', name: 'מסורים' },
  { url: 'https://www.semicom.co.il/tools/hand-tools/scissors', name: 'מספריים' },
  { url: 'https://www.semicom.co.il/tools/hand-tools/different-keys', name: 'מפתחות שונים' },
  { url: 'https://www.semicom.co.il/tools/hand-tools/cutting-knife', name: 'סכינים' },
  { url: 'https://www.semicom.co.il/tools/hand-tools/boxot', name: 'סט בוקסות' },
  { url: 'https://www.semicom.co.il/tools/hand-tools/hammers-and-axes', name: 'פטישים וגרזנים' },
  { url: 'https://www.semicom.co.il/tools/hand-tools/pliers', name: 'פליירים' },
  { url: 'https://www.semicom.co.il/tools/hand-tools/cutters', name: 'קטרים' },
  { url: 'https://www.semicom.co.il/tools/hand-tools/clamps-and-cleav', name: 'קליבות ומלחציים' },
  { url: 'https://www.semicom.co.il/tools/storage-and-carrying-of-tools', name: 'אחסון ונשיאת כלי עבודה' },
  { url: 'https://www.semicom.co.il/tools/storage-and-carrying-of-tools/connyt', name: 'כונניות' },
  { url: 'https://www.semicom.co.il/tools/storage-and-carrying-of-tools/toolboxes', name: 'ארגזי כלים' },
  { url: 'https://www.semicom.co.il/tools/storage-and-carrying-of-tools/tool-bags', name: 'תיקים לכלי עבודה' },
  { url: 'https://www.semicom.co.il/tools/ladders', name: 'סולמות' },
  { url: 'https://www.semicom.co.il/tools/carts-for-tools', name: 'עגלות' },
  { url: 'https://www.semicom.co.il/tools/desktops-and-support', name: 'שולחנות עבודה ותמיכה' },
  { url: 'https://www.semicom.co.il/tools/accessories-for-tools', name: 'ציוד עבודה ואביזרים לכלי עבודה' },
  { url: 'https://www.semicom.co.il/tools/accessories-for-tools/sonicraft-accessories', name: 'אביזרים לסוניקרפטר' },
  { url: 'https://www.semicom.co.il/tools/accessories-for-tools/polishing-and-grinding-products', name: 'מוצרי ליטוש והשחזה' },
  { url: 'https://www.semicom.co.il/tools/accessories-for-tools/chisels', name: 'מקדחים ואזמלים' },
  { url: 'https://www.semicom.co.il/tools/accessories-for-tools/drill-adapters', name: 'מתאמים למקדחה' },
  { url: 'https://www.semicom.co.il/tools/accessories-for-tools/set-of-bits', name: 'סט ביטים' },
  { url: 'https://www.semicom.co.il/tools/marct-nitor', name: 'מערכות ניטור' },
  { url: 'https://www.semicom.co.il/tools/soldering-equipment', name: 'ציוד הלחמה' },
  { url: 'https://www.semicom.co.il/tools/magnifying-glass', name: 'זכוכית מגדלת' },
  { url: 'https://www.semicom.co.il/tools/protective-equipment-for-work', name: 'ציוד מיגון לעבודה' },
  { url: 'https://www.semicom.co.il/tools/locks-and-safes', name: 'מנעולים וכספות' },
  { url: 'https://www.semicom.co.il/tools/zip-tie', name: 'אזיקונים' },
  { url: 'https://www.semicom.co.il/tools/kli-ebvdh-sale', name: 'כלי עבודה SALE' },
  { url: 'https://www.semicom.co.il/lighting', name: 'תאורה' },
  { url: 'https://www.semicom.co.il/lighting/indoor-lighting', name: 'תאורת פנים' },
  { url: 'https://www.semicom.co.il/lighting/indoor-lighting/pendant-lights', name: 'מנורות תלויות' },
  { url: 'https://www.semicom.co.il/lighting/indoor-lighting/indoor-wall-lights', name: 'מנורות קיר פנים' },
  { url: 'https://www.semicom.co.il/lighting/indoor-lighting/flush-ceiling-lights', name: 'מנורות צמודות תקרה' },
  { url: 'https://www.semicom.co.il/lighting/indoor-lighting/recessed-spotlights', name: 'ספוטים שקועים לתקרה' },
  { url: 'https://www.semicom.co.il/lighting/indoor-lighting/cylinder-spotlights', name: 'ספוטים צילינדרים' },
  { url: 'https://www.semicom.co.il/lighting/indoor-lighting/track-lighting', name: 'פסי צבירה לתאורה' },
  { url: 'https://www.semicom.co.il/lighting/indoor-lighting/magnetic-lighting', name: 'תאורה מגנטית' },
  { url: 'https://www.semicom.co.il/lighting/indoor-lighting/standing-table-lamps', name: 'מנורות עומדות ושולחן' },
  { url: 'https://www.semicom.co.il/lighting/indoor-lighting/led-panels', name: 'פאנלים LED' },
  { url: 'https://www.semicom.co.il/lighting/indoor-lighting/led-strips', name: 'פסי לד' },
  { url: 'https://www.semicom.co.il/lighting/outdoor-lighting', name: 'תאורת חוץ' },
  { url: 'https://www.semicom.co.il/lighting/outdoor-lighting/garden-lighting', name: 'תאורה לגינה' },
  { url: 'https://www.semicom.co.il/lighting/outdoor-lighting/outdoor-wall-lights', name: 'מנורות קיר חוץ' },
  { url: 'https://www.semicom.co.il/lighting/outdoor-lighting/waterproof-ceiling-lights', name: 'צמודי תקרה מוגני מים' },
  { url: 'https://www.semicom.co.il/lighting/outdoor-lighting/floodlights', name: 'פרוז׳קטורים ותאורת הצפה' },
  { url: 'https://www.semicom.co.il/lighting/outdoor-lighting/waterproof-led-strips', name: 'פסי לד מוגני מים' },
  { url: 'https://www.semicom.co.il/lighting/outdoor-lighting/motion-sensor-lighting', name: 'תאורה עם חיישן תנועה' },
  { url: 'https://www.semicom.co.il/lighting/outdoor-lighting/solar-lighting', name: 'תאורה סולארית' },
  { url: 'https://www.semicom.co.il/lighting/outdoor-lighting/string-lights', name: 'גרילנדות תאורה' },
  { url: 'https://www.semicom.co.il/lighting/emergency-and-safety-lighting', name: 'תאורת חירום ובטיחות' },
  { url: 'https://www.semicom.co.il/lighting/emergency-and-safety-lighting/emergency-lighting', name: 'תאורת חירום' },
  { url: 'https://www.semicom.co.il/lighting/emergency-and-safety-lighting/exit-signs', name: 'שלטי יציאה' },
  { url: 'https://www.semicom.co.il/lighting/light-bulbs', name: 'נורות' },
  { url: 'https://www.semicom.co.il/lighting/light-bulbs/e27-bulbs', name: 'נורות E27' },
  { url: 'https://www.semicom.co.il/lighting/light-bulbs/e14-bulbs', name: 'נורות E14' },
  { url: 'https://www.semicom.co.il/lighting/light-bulbs/gu10-bulbs', name: 'נורות G' },
  { url: 'https://www.semicom.co.il/lighting/light-bulbs/fluorescent-bulbs', name: 'נורות T8' },
  { url: 'https://www.semicom.co.il/lighting/flashlights', name: 'פנסים' },
  { url: 'https://www.semicom.co.il/lighting/flashlights/handheld-flashlights', name: 'פנסי יד' },
  { url: 'https://www.semicom.co.il/lighting/flashlights/headlamps', name: 'פנסי ראש' },
  { url: 'https://www.semicom.co.il/lighting/flashlights/work-lights', name: 'פנסי עבודה' },
  { url: 'https://www.semicom.co.il/lighting/industrial-lighting', name: 'תאורה תעשייתית' },
  { url: 'https://www.semicom.co.il/lighting/industrial-lighting/industrial-led-panels', name: 'פאנלים תעשייתיים' },
  { url: 'https://www.semicom.co.il/lighting/industrial-lighting/warehouse-lighting', name: 'תאורת מחסנים' },
  { url: 'https://www.semicom.co.il/lighting/industrial-lighting/industrial-floodlights', name: 'פרוז׳קטורים תעשייתיים' },
  { url: 'https://www.semicom.co.il/lighting/industrial-lighting/parking-lot-lighting', name: 'תאורת חניונים' },
  { url: 'https://www.semicom.co.il/lighting/sale-gvpi-tavrh', name: 'SALE גופי תאורה' },
  { url: 'https://www.semicom.co.il/bath-accessories', name: 'אביזרי אמבטיה' },
  { url: 'https://www.semicom.co.il/bath-accessories/bath-accessories', name: 'אביזרי אמבטיה' },
  { url: 'https://www.semicom.co.il/bath-accessories/faucet', name: 'ברזים' },
  { url: 'https://www.semicom.co.il/bath-accessories/shower-faucet-set', name: 'מוטות פינוק וסטים לאמבטיה' },
  { url: 'https://www.semicom.co.il/bath-accessories/electric-water-heater', name: 'מחמם מים חשמלי' },
  { url: 'https://www.semicom.co.il/bath-accessories/mravt-ld', name: 'מראות לד' },
  { url: 'https://www.semicom.co.il/bath-accessories/bida', name: 'בידה מושב אסלה' },
  { url: 'https://www.semicom.co.il/bath-accessories/abizri-ambtih-sale', name: 'אביזרי אמבטיה SALE' },
  { url: 'https://www.semicom.co.il/multimedia-and-mobile', name: 'מולטימדיה וסלולר' },
  { url: 'https://www.semicom.co.il/multimedia-and-mobile/computer-accessories', name: 'אביזרי מחשב' },
  { url: 'https://www.semicom.co.il/multimedia-and-mobile/computer-accessories/computer-mouse', name: 'עכברים למחשב' },
  { url: 'https://www.semicom.co.il/multimedia-and-mobile/computer-accessories/computer-sets', name: 'סטים למחשב' },
  { url: 'https://www.semicom.co.il/multimedia-and-mobile/headphones', name: 'אוזניות' },
  { url: 'https://www.semicom.co.il/multimedia-and-mobile/cables', name: 'כבלים' },
  { url: 'https://www.semicom.co.il/multimedia-and-mobile/memory-cards', name: 'כרטיסי זיכרון' },
  { url: 'https://www.semicom.co.il/multimedia-and-mobile/chargers-and-cables', name: 'מטענים וכבלים' },
  { url: 'https://www.semicom.co.il/multimedia-and-mobile/phone-stands', name: 'מעמדים לטלפונים' },
  { url: 'https://www.semicom.co.il/multimedia-and-mobile/viewing-and-audio-systems', name: 'רמקולים ואודיו' },
  { url: 'https://www.semicom.co.il/multimedia-and-mobile/backup-batteries', name: 'סוללות גיבוי' },
  { url: 'https://www.semicom.co.il/multimedia-and-mobile/office-products', name: 'מוצרי משרד' },
  { url: 'https://www.semicom.co.il/multimedia-and-mobile/monitors', name: 'אינטרקום' },
  { url: 'https://www.semicom.co.il/tvs', name: 'טלוויזיות' },
  { url: 'https://www.semicom.co.il/tvs/tvs', name: 'טלוויזיות' },
  { url: 'https://www.semicom.co.il/tvs/tv-hanging-facilities', name: 'מתקני תלייה לטלוויזיה' },
  { url: 'https://www.semicom.co.il/tvs/kablim-tv', name: 'כבלים' },
  { url: 'https://www.semicom.co.il/electric-house', name: 'חשמל חכם' },
  { url: 'https://www.semicom.co.il/electric-house/electric-house-wi-fi-semicom-smart', name: 'בית חכם Wi-Fi Semicom Smart' },
  { url: 'https://www.semicom.co.il/electric-house/electric-house-wi-fi-semicom-smart/smart-switches-semicom-smart', name: 'מתגים חכמים Semicom Smart' },
  { url: 'https://www.semicom.co.il/electric-house/electric-house-wi-fi-semicom-smart/wireless-security-camera-semicom-smart', name: 'מצלמת אבטחה אלחוטית Semicom Smart' },
  { url: 'https://www.semicom.co.il/electric-house/electric-house-wi-fi-semicom-smart/related-products-semicom-smart', name: 'מוצרים נלווים  Semicom Smart' },
  { url: 'https://www.semicom.co.il/electric-house/bit-hkm-semicom-smart-zigbee', name: 'בית חכם Semicom Smart ZigBee' },
  { url: 'https://www.semicom.co.il/electric-house/bit-hkm-semicom-smart-zigbee/mtgim-hkmim-semicom-smart-zigbee', name: 'מתגים חכמים Semicom Smart ZigBee' },
  { url: 'https://www.semicom.co.il/electric-house/bit-hkm-semicom-smart-zigbee/mvcrim-nlvvim-semicom-smart-zigbee', name: 'מוצרים נלווים Semicom Smart ZigBee' },
  { url: 'https://www.semicom.co.il/electrical-accessories', name: 'אביזרי חשמל' },
  { url: 'https://www.semicom.co.il/electrical-accessories/detectors', name: 'גלאי עשן' },
  { url: 'https://www.semicom.co.il/electrical-accessories/timers', name: 'טיימרים' },
  { url: 'https://www.semicom.co.il/electrical-accessories/industrial-cables', name: 'כבלים לתעשייה' },
  { url: 'https://www.semicom.co.il/electrical-accessories/surge-protector-wall-tap', name: 'מגני ברקים' },
  { url: 'https://www.semicom.co.il/electrical-accessories/blowers-for-industry-and-construction', name: 'מפוחים לתעשייה ובנייה' },
  { url: 'https://www.semicom.co.il/electrical-accessories/power-strip', name: 'מפצלים' },
  { url: 'https://www.semicom.co.il/electrical-accessories/doorbells', name: 'פעמוני דלת' },
  { url: 'https://www.semicom.co.il/electrical-accessories/multi-sokets', name: 'רבי שקע' },
  { url: 'https://www.semicom.co.il/electrical-accessories/sockets-and-switches', name: 'שקעים ומפסקים' },
  { url: 'https://www.semicom.co.il/electrical-accessories/drums-and-extension-cables', name: 'תופים וכבלים מאריכים' },
  { url: 'https://www.semicom.co.il/projects-lighting', name: 'פרוייקטים' },
  { url: 'https://www.semicom.co.il/projects-lighting/mavvrrim-tewiitim', name: 'מאווררים תעשייתיים' },
  { url: 'https://www.semicom.co.il/projects-lighting/profiles', name: 'פרופילים' },
  { url: 'https://www.semicom.co.il/projects-lighting/professional-track-lighting', name: 'פסי צבירה מקצועיים' },
  { url: 'https://www.semicom.co.il/projects-lighting/professional-recessed-lighting', name: 'שקועי תקרה מקצועיים' },
  { url: 'https://www.semicom.co.il/projects-lighting/warehouse-lighting-projects', name: 'תאורת מחסנים' },
  { url: 'https://www.semicom.co.il/projects-lighting/emergency-lighting-projects', name: 'תאורת חירום' },
  { url: 'https://www.semicom.co.il/projects-lighting/linear-lighting-projects', name: 'תאורה ליניארית' },
  { url: 'https://www.semicom.co.il/projects-lighting/street-lighting-projects', name: 'תאורת רחוב' },
  { url: 'https://www.semicom.co.il/projects-lighting/armatures-projects', name: 'ארמטורה' },
  { url: 'https://www.semicom.co.il/projects-lighting/professional-flood-lighting', name: 'תאורת הצפה מקצועית' },
  { url: 'https://www.semicom.co.il/new', name: 'חדש' },
];

async function scrapeSemicomCategory(page, categoryUrl, categoryName, diagnostic = false) {
  const products = [];
  let pageNum = 1;
  let hasMore = true;
  const seenPageUrls = new Set(); // הגנת לולאה אינסופית

  while (hasMore) {
    const url = pageNum === 1 ? categoryUrl : `${categoryUrl}${categoryUrl.includes('?') ? '&' : '?'}p=${pageNum}`;
    if (seenPageUrls.has(url)) break;
    seenPageUrls.add(url);

    let response = null;
    try {
      response = await page.goto(url, { waitUntil: 'networkidle2', timeout: 20000 });
      await sleep(1500);
    } catch (e) {
      console.error(`    ⚠️ Semicom "${categoryName}" עמוד ${pageNum} שגיאת טעינה:`, e.message);
      break;
    }

    // אבחון חד-פעמי: מה בדיוק חוזר מהשרת בפועל (סטטוס HTTP, כותרת, קטע מהטקסט)
    if (diagnostic && pageNum === 1) {
      try {
        const diag = await page.evaluate(() => ({
          title: document.title,
          bodyLen: document.body ? document.body.innerText.length : 0,
          bodySnippet: document.body ? document.body.innerText.slice(0, 300).replace(/\s+/g, ' ') : '',
          hasProductGrid: !!document.querySelector('.products-grid, .products.wrapper'),
          hasCloudflareChallenge: /just a moment|checking your browser|cf-browser-verification/i.test(document.body ? document.body.innerText : ''),
        }));
        console.log('  🩺 אבחון Semicom (עמוד ראשון בלבד):');
        console.log('     HTTP status:', response ? response.status() : 'אין תגובה');
        console.log('     כותרת הדף:', diag.title);
        console.log('     יש products-grid בדף:', diag.hasProductGrid);
        console.log('     חשד לאתגר Cloudflare:', diag.hasCloudflareChallenge);
        console.log('     אורך טקסט הגוף:', diag.bodyLen);
        console.log('     תחילת הטקסט:', diag.bodySnippet);
      } catch (e) {
        console.log('  🩺 אבחון נכשל:', e.message);
      }
    }

    // גלילה איטית לכל אורך הדף — כדי שתמונות lazy-load "יתעוררו" ויקבלו
    // את ה-src האמיתי שלהן לפני שאנחנו קוראים את הנתונים. בלי זה, מוצרים
    // שלא נכנסו לתצוגה מיד מקבלים placeholder גנרי במקום התמונה האמיתית.
    try {
      await page.evaluate(async () => {
        await new Promise((resolve) => {
          let total = 0;
          const step = 500;
          const timer = setInterval(() => {
            window.scrollBy(0, step);
            total += step;
            if (total >= document.body.scrollHeight - window.innerHeight) {
              clearInterval(timer);
              resolve();
            }
          }, 120);
        });
      });
      await sleep(800);
    } catch { /* לא קריטי אם הגלילה נכשלת */ }

    const items = await page.evaluate(() => {
      // li.item.product.product-item הוא הדפוס הרגיל של Magento, עם גיבוי
      // ל-li.product-item למקרה שהערכה משתמשת בפחות מחלקות על אותו רכיב.
      const cards = document.querySelectorAll('li.item.product.product-item, li.product-item');
      return [...cards].map(card => {
        // כאן וגם בתמונה למטה — חיפוש נפרד ומודרג, לא querySelector משולב
        // עם פסיק (זה לא באמת מבטיח עדיפות; זה לוקח את מה שמופיע ראשון
        // ב-HTML מבין כל האפשרויות, לא בהכרח את הרלוונטי ביותר).
        const linkEl = card.querySelector('.product-item-name a.product-item-link') || card.querySelector('a.product-item-link');
        // finalPrice = המחיר בפועל. במבצע יש גם oldPrice, ואסור לקחת אותו.
        const priceEl = card.querySelector('[data-price-type="finalPrice"][data-price-amount]')
          || card.querySelector('.price-wrapper[data-price-amount]') || card.querySelector('[data-price-amount]');
        // חיפוש נפרד ומודרג — לא querySelector משולב עם פסיק, כי זה לא באמת
        // מבטיח עדיפות ל-product-image-photo. לוגו מותג שמופיע קודם ב-HTML
        // (לפני תמונת המוצר עצמה) "זוכה" בטעות אם משתמשים בסלקטור משולב.
        const imgEl = card.querySelector('img.product-image-photo') || card.querySelector('img');
        const skuEl = card.querySelector('.sku-preview'); // מאומת מול האתר בפועל
        // מעדיפים data-src/data-original (התמונה האמיתית ב-lazy-load) על פני
        // src, כי src עלול עדיין להצביע על placeholder גנרי (למשל תמונת
        // הבאנר של הקטגוריה) במוצרים שלא נכנסו לתצוגה לפני הגלילה.
        // חוזרים ל-src בלבד — זה מה שאומת בפועל מול האתר (הבלנדרים).
        // ה-data-src לא בהכרח קיים בעיצוב הזה, וניסיון להעדיף אותו החזיר ריק.
        let img = imgEl?.src || '';
        // הגנה: תמונות באנר של קטגוריה (לא מוצר) נראות כמו .../media/catalog/category/...
        if (/\/media\/catalog\/category\//i.test(img)) img = '';
        return {
          title: linkEl?.textContent?.trim() || '',
          url: linkEl?.href || '',
          priceAmount: priceEl?.getAttribute('data-price-amount') || '',
          img,
          sku: skuEl?.textContent?.trim() || '',
          // מלאי: מוצר שאזל נשאר ברשימה עם תג .stock.unavailable ("OUT OF STOCK") ובלי
          // כפתור הוספה לסל (אומת מול האתר, 29.12.2026). בלי הקריאה הזו כל מה שמופיע
          // ברשימה נשמר כזמין, והאתר שלנו מכר מוצרים שאין בסמיקום.
          out: !!card.querySelector('.stock.unavailable')
            || /out\s*of\s*stock|אזל|לא במלאי|חסר במלאי/i.test(card.querySelector('.stock-badge-wrapper')?.textContent || ''),
        };
      }).filter(p => p.title);
    });

    const withImg = items.filter(p => p.img).length;
    console.log(`    Semicom "${categoryName}" עמוד ${pageNum}: ${items.length} מוצרים (${withImg} עם תמונה, ${items.filter(p => p.out).length} אזלו)`);
    if (items.length === 0) break;

    for (const item of items) {
      const priceNum = Math.round(parseFloat(item.priceAmount) || 0); // מחיר ספק גולמי, בלי רווח
      const mirroredImg = await mirrorImageToR2(item.img); // מעלה ל-R2 כדי ש-Railway יוכל לגשת אליה
      products.push({
        title: item.title,
        price: priceNum ? `${priceNum} ₪` : '',
        priceNum,
        img: mirroredImg,
        url: item.url,
        type: detectType(item.title),
        supplier: 'Semicom',
        brand: detectBrand(item.title),
        stock: item.out ? 'אזל' : 'זמין',
        category: categoryName,
        sku: item.sku,
        scrapedAt: new Date().toISOString(),
        ...extractSpecs(item.title),
      });
    }

    // רוב הקטגוריות בסמיקום מחזירות את כל המוצרים בעמוד אחד (בלי פאגינציה
    // כלל — מאומת מול האתר). בודקים כמה וריאציות נפוצות של כפתור "הבא"
    // בכל זאת, למקרה שקטגוריה גדולה יותר כן מפגינת.
    const hasNext = await page.evaluate(() => {
      return !!document.querySelector(
        '.pages a.action.next, .pages-item-next a, a.action.next:not(.disabled), li.pages-item-next a'
      );
    });
    hasMore = hasNext && items.length > 0;
    pageNum++;
    if (pageNum > 30) break; // הגנת לולאה אינסופית
    await sleep(1000);
  }

  return products;
}

// ── תיאור + מפרט מדף המוצר ──
// דף הקטגוריה מכיל רק שם/מחיר/תמונה. התיאור (#description) והמפרט
// (#product-attribute-specs-table) נמצאים בדף המוצר עצמו. מושכים אותם
// ב-fetch מתוך הדפדפן (אותו origin ועוגיות) — בלי לטעון דף מלא לכל מוצר.
const SEMICOM_DETAIL_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000; // רענון תיאור כל שבועיים
const SEMICOM_DETAIL_BATCH = 24;

function fetchSemicomDetailsInPage(urls) {
  const KEEP = new Set(['UL', 'OL', 'LI', 'P', 'BR', 'B', 'STRONG', 'EM', 'I', 'U', 'H2', 'H3', 'H4',
    'TABLE', 'TBODY', 'THEAD', 'TR', 'TD', 'TH']);
  const DROP = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'FORM', 'IMG', 'VIDEO', 'BUTTON', 'INPUT', 'SVG', 'NOSCRIPT']);
  const escHtml = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // משאיר רק תגיות עיצוב בסיסיות, בלי שום מאפיין (קישורים, style, class)
  const clean = (node) => {
    let out = '';
    for (const n of node.childNodes) {
      if (n.nodeType === 3) { out += escHtml(n.textContent.replace(/\s+/g, ' ')); continue; }
      if (n.nodeType !== 1) continue;
      const tag = n.tagName.toUpperCase();
      if (DROP.has(tag)) continue;
      if (tag === 'BR') { out += '<br>'; continue; }
      const inner = clean(n);
      if (!inner.trim()) continue;
      if (KEEP.has(tag)) out += `<${tag.toLowerCase()}>${inner}</${tag.toLowerCase()}>`;
      else out += tag === 'DIV' ? inner + '<br>' : inner;
    }
    return out;
  };
  const one = async (url) => {
    try {
      const r = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(20000) });
      if (!r.ok) return { ok: false, status: r.status };
      const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
      if (!doc.querySelector('.product-info-main, .product.data.items')) return { ok: false, status: 'not-product' };
      const descEl = doc.querySelector('#description .product.attribute.description .value')
        || doc.querySelector('.product.attribute.description .value') || doc.querySelector('#description');
      const specs = [...doc.querySelectorAll('#product-attribute-specs-table tr')].map((tr) => [
        (tr.querySelector('th')?.textContent || '').replace(/\s+/g, ' ').trim(),
        (tr.querySelector('td')?.textContent || '').replace(/\s+/g, ' ').trim(),
      ]).filter(([k, v]) => k && v);
      // כל תמונות המוצר בגודל מלא (הגלריה של Magento)
      let gallery = [];
      for (const s of doc.querySelectorAll('script[type="text/x-magento-init"]')) {
        if (!s.textContent.includes('mage/gallery/gallery')) continue;
        try {
          const find = (o) => { for (const k in o) { if (k === 'mage/gallery/gallery') return o[k]; if (o[k] && typeof o[k] === 'object') { const r = find(o[k]); if (r) return r; } } return null; };
          gallery = (find(JSON.parse(s.textContent))?.data || []).filter((g) => g.type === 'image' && g.full && !/placeholder/i.test(g.full))
            .sort((a, b) => Number(b.isMain) - Number(a.isMain)).map((g) => g.full).slice(0, 5);
        } catch { /* גלריה לא תקינה – ממשיכים בלי */ }
        break;
      }
      return { ok: true, gallery, description: descEl ? clean(descEl).trim().slice(0, 5000) : '', specs };
    } catch (e) { return { ok: false, status: String(e.message || e) }; }
  };
  return (async () => {
    const out = new Array(urls.length);
    let next = 0;
    await Promise.all([0, 1, 2].map(async () => {
      while (next < urls.length) {
        const i = next++;
        out[i] = await one(urls[i]);
        await new Promise((r) => setTimeout(r, 250));
      }
    }));
    return out;
  })();
}

async function addSemicomDetails(page, products, existing) {
  const now = Date.now();
  const known = new Map(existing.filter((p) => p.supplier === 'Semicom' && p.detailAt && Array.isArray(p.gallery)).map((p) => [productKey(p), p]));
  const todo = products.filter((p) => {
    const old = known.get(productKey(p));
    return p.url && !(old && now - Date.parse(old.detailAt) < SEMICOM_DETAIL_MAX_AGE_MS);
  });
  console.log(`  📝 Semicom: מושך תיאור ומפרט ל-${todo.length} מוצרים (${products.length - todo.length} כבר עדכניים)`);
  let done = 0, failed = 0, badBatches = 0;
  for (let i = 0; i < todo.length; i += SEMICOM_DETAIL_BATCH) {
    const batch = todo.slice(i, i + SEMICOM_DETAIL_BATCH);
    let res = [];
    try { res = await page.evaluate(fetchSemicomDetailsInPage, batch.map((p) => p.url)); }
    catch (e) { console.error('    ⚠️ Semicom פרטים:', e.message); }
    let okInBatch = 0;
    batch.forEach((p, k) => {
      const d = res[k];
      if (!d || !d.ok) { failed++; return; } // נשאר מה שכבר שמור ב-KV
      p.description = d.description;
      p.specs = d.specs;
      p.gallery = d.gallery;
      p.detailAt = new Date().toISOString();
      done++; okInBatch++;
    });
    if (!okInBatch) {
      console.error('    ⚠️ Semicom פרטים: אצווה שלמה נכשלה, סיבה:', res[0]?.status ?? 'אין תשובה');
      if (++badBatches >= 3) { console.error('    ⛔ עוצר משיכת פרטים (כנראה חסימה). השאר יושלם בריצה הבאה.'); break; }
      await sleep(15000);
    } else badBatches = 0;
    if (i && (i / SEMICOM_DETAIL_BATCH) % 10 === 0) console.log(`    📝 ${i + batch.length}/${todo.length}`);
  }
  console.log(`  ✅ Semicom פרטים: ${done} נמשכו, ${failed} נכשלו`);
}

// ── תמונות סמיקום לאתר ──
// שרת הניהול חסום בסמיקום, ולכן המחשב הזה מוריד כל תמונה ושולח אותה אליו, והוא
// מעלה אותה לאחסון של החנות. מפתח החתימה נוצר בשרת ונקרא כאן מה-KV המשותף.
const ADMIN_URL = (process.env.ADMIN_URL || 'https://comphone-admin-production.up.railway.app').replace(/\/+$/, '');
const imageKey = (u) => String(u || '').replace(/^.*\/media\/catalog\/product\//, '').replace(/^cache\/[0-9a-f]+\//, '');

async function kvRead(key) {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/storage/kv/namespaces/${CF_KV_NAMESPACE}/values/${key}`, { headers: { Authorization: `Bearer ${CF_API_TOKEN}` } });
  if (!r.ok) return null;
  const t = await r.text();
  try { return JSON.parse(t); } catch { return t; }
}

async function uploadSemicomImages(products, budgetMs = 100 * 60 * 1000) {
  const secret = String(await kvRead('semicom_img_key') || '');
  if (secret.length < 32) { console.log('🖼️  אין מפתח העלאת תמונות ב-KV, מדלג'); return; }
  const done = (await kvRead('semicom_img_map')) || {};
  const seen = new Set();
  const jobs = [];
  // קודם התמונה הראשית של כל המוצרים, ואז התמונות הנוספות
  for (let i = 0; i < 5; i++) for (const p of products) {
    const u = (p.gallery || [])[i], k = imageKey(u);
    if (!u || done[k] || seen.has(k) || p.stock === 'אזל') continue;
    seen.add(k); jobs.push({ u, k });
  }
  console.log(`🖼️  תמונות סמיקום: ${jobs.length} להעלאה, ${Object.keys(done).length} כבר באתר`);
  if (!jobs.length) return;
  const end = Date.now() + budgetMs;
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-setuid-sandbox'] });
  let ok = 0, bad = 0, streak = 0;
  try {
    const page = await browser.newPage();
    await page.goto('https://www.semicom.co.il/', { waitUntil: 'domcontentloaded', timeout: 60000 });
    let next = 0;
    const worker = async () => {
      while (next < jobs.length && Date.now() < end && streak < 15) {
        const j = jobs[next++];
        try {
          const b64 = await page.evaluate(async (u) => {
            const r = await fetch(u, { signal: AbortSignal.timeout(20000) });
            if (!r.ok || !/^image\//.test(r.headers.get('content-type') || '')) throw new Error('image ' + r.status);
            const b = new Uint8Array(await r.arrayBuffer());
            let s = ''; for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode(...b.subarray(i, i + 32768));
            return btoa(s);
          }, j.u);
          const buf = Buffer.from(b64, 'base64');
          const ts = String(Date.now());
          const sig = crypto.createHmac('sha256', secret).update(`${ts}.${j.k}.${crypto.createHash('sha256').update(buf).digest('hex')}`).digest('hex');
          const r = await fetch(`${ADMIN_URL}/api/semicom/image?k=${encodeURIComponent(j.k)}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-ts': ts, 'x-sig': sig }, body: buf, signal: AbortSignal.timeout(90000) });
          if (!r.ok) throw new Error('שרת ' + r.status + ' ' + (await r.text()).slice(0, 120));
          ok++; streak = 0;
          if (ok % 100 === 0) console.log(`    🖼️  ${ok}/${jobs.length}`);
        } catch (e) { bad++; streak++; if (bad <= 5) console.error('    ⚠️ תמונה:', j.k, e.message); }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
  } finally { await browser.close(); }
  console.log(`  ✅ תמונות: ${ok} הועלו, ${bad} נכשלו, ${jobs.length - ok - bad} לריצה הבאה`);
}

async function scrapeSemicom(page, existing = []) {
  console.log('🔍 Scraping Semicom (כל האתר, לפי קטגוריות)...');
  const allProducts = [];
  const categories = SEMICOM_CATEGORIES;

  try {
    console.log(`  🔎 Semicom: ${categories.length} קטגוריות ברשימה הקבועה`);

    // אבחון מוקדם מול קטגוריה שידוע בוודאות שיש בה מוצרים (אומת ידנית בדפדפן)
    console.log('  🩺 בודק קודם קטגוריית בקרה ידועה (בלנדרים) לפני הסריקה המלאה...');
    await scrapeSemicomCategory(page, 'https://www.semicom.co.il/appliances/kitchen-appliances/blenders', 'בדיקת בקרה', true);

    for (const cat of categories) {
      const catProducts = await scrapeSemicomCategory(page, cat.url, cat.name, false);
      allProducts.push(...catProducts);
      await sleep(800);
    }
  } catch (e) {
    console.error('  ❌ Semicom error:', e.message);
  }

  // דדופ: קודם לפי SKU, ואם אין - לפי שם+URL
  const seen = new Set();
  const unique = allProducts.filter(p => {
    const key = p.sku ? `sku:${p.sku}` : `${p.supplier}:${p.title}:${p.url}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  console.log(`  ✅ Semicom: ${unique.length} מוצרים ייחודיים מתוך ${categories.length} קטגוריות, מהם ${unique.filter(p => p.stock === 'אזל').length} אזלו אצל הספק`);
  // כשל כאן לא פוגע במחירים שכבר נסרקו
  try { if (unique.length) await addSemicomDetails(page, unique, existing); }
  catch (e) { console.error('  ⚠️ Semicom פרטים:', e.message); }
  return unique;
}

// ══════════════════════════════════════════
// SCRAPER 6: CMS
// ══════════════════════════════════════════
async function scrapeCMS(page) {
  console.log('🔍 Scraping CMS...');
  console.log('  ⚠️ CMS: Protected by CAPTCHA — skipping');
  return [];
}


// ══════════════════════════════════════════
// SCRAPER 7: הראל (Hareli) — סריקת DOM לפי קטגוריה
//
// תיקון: היו כאן בעבר שתי פונקציות scrapeHareli באותו שם - גרסת ה-DOM
// (שכיסתה את כל הקטגוריות כולל 5017="מכשירים") וגרסת API ישיר
// (harelserver778.herokuapp.com, שמכסה רק "רמקולים ואוזניות" ו"סוללות").
// ב-JS ההגדרה השנייה "דורסת" את הראשונה בשקט - בפועל רק גרסת ה-API
// רצה כל הזמן, ולכן קטגוריית "מכשירים" (5017) מעולם לא הגיעה ל-KV.
// זו הפונקציה המאוחדת היחידה עכשיו - מבוססת DOM (מכסה גם 5017),
// עם תוספת מחיר קבועה של 400 ₪ לכל מוצר בקטגוריית "מכשירים" בלבד.
// ══════════════════════════════════════════
async function scrapeHareli(page) {
  console.log('🔍 Scraping Hareli...');
  const products = [];

  // תוספת מחיר קבועה לקטגוריית "מכשירים" (ID 5017) בלבד.
  // המחיר אצל הראל מוצג "כולל מע"מ" - לכן זו תוספת שקלית פשוטה,
  // בלי מכפיל מע"מ נוסף (בשונה מנוסחת Atomic/Lenovo).
  const HARELI_MACHINES_CATEGORY_ID = 5017;
  const HARELI_MACHINES_MARKUP = 400;

  try {
    // כל המוצרים נטענים ב-JS bundle — סורק קטגוריה קטגוריה
    const categoryIds = [5001,5002,5003,5004,5005,5006,5007,5008,5009,
                         5010,5011,5012,5013,5014,5017,5018,5030];

    for (const catId of categoryIds) {
      await page.goto(`https://catalog.hareli.co.il/products/${catId}`,
        { waitUntil: 'networkidle2', timeout: 20000 });
      await sleep(3000);

      // גלילה למטה עד שכמות המוצרים מתייצבת - תופס גם מוצרים ב-lazy load
      let lastCount = -1;
      let stableRounds = 0;
      for (let i = 0; i < 15 && stableRounds < 2; i++) {
        const count = await page.evaluate(() => document.querySelectorAll('.singleProduct').length);
        stableRounds = count === lastCount ? stableRounds + 1 : 0;
        lastCount = count;
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await sleep(700);
      }

      const catItems = await page.evaluate(() => {
        const results = [];
        document.querySelectorAll('.singleProduct').forEach(card => {
          const spans = [...card.querySelectorAll('span')];
          const img = card.querySelector('img');

          // שם המוצר — span ראשון עם טקסט
          const nameSpan = spans.find(s => s.textContent.trim().length > 5
            && !s.textContent.includes('₪'));

          // מחיר — span עם מספר בלבד
          const priceSpan = spans.find(s => /^[\d,]+$/.test(s.textContent.trim()));

          // קטגוריה
          const catSpans = spans.filter(s => s.className.includes('border-bottom'));

          if (nameSpan) {
            results.push({
              title: nameSpan.textContent.trim(),
              price: priceSpan ? priceSpan.textContent.trim() : '',
              img: img ? img.src : '',
              category: catSpans[0]?.textContent?.trim() || '',
              subCategory: catSpans[1]?.textContent?.trim() || '',
            });
          }
        });
        return results;
      });

      console.log(`    Hareli cat ${catId}: ${catItems.length} products`);

      for (const item of catItems) {
        if (!item.title || item.title.length < 3) continue;
        let priceNum = parseInt(item.price.replace(/[^\d]/g,'')) || 0;

        // תוספת 400 ₪ רק למוצרים בקטגוריית "מכשירים" (5017)
        if (catId === HARELI_MACHINES_CATEGORY_ID && priceNum > 0) {
          priceNum += HARELI_MACHINES_MARKUP;
        }

        products.push({
          title: item.title,
          price: priceNum ? `${priceNum} ₪` : '',
          priceNum,
          img: item.img,
          url: `https://catalog.hareli.co.il/products/${catId}`,
          type: detectType(item.title),
          supplier: 'Hareli',
          brand: detectBrand(item.title),
          stock: 'זמין',
          category: item.category,
          subCategory: item.subCategory,
          ...extractSpecs(item.title),
        });
      }
      await sleep(1000);
    }
  } catch (e) {
    console.error('  ❌ Hareli error:', e.message);
  }

  console.log(`  ✅ Hareli: ${products.length} products`);
  return products;
}


// זהות מוצר. בסמיקום יש מוצרים שונים עם שם זהה לגמרי (למשל שני
// "בלנדר חשמלי 600W" במחירים שונים), ולכן שם מזהים לפי מק"ט.
function productKey(p) {
  return p.supplier === 'Semicom' && p.sku
    ? `Semicom:sku:${String(p.sku).trim().toLowerCase()}`
    : `${p.supplier}:${p.title}`;
}

async function loadExistingCatalog() {
  const baseUrl = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/storage/kv/namespaces/${CF_KV_NAMESPACE}/values`;
  const parts = await Promise.all(['catalog_1', 'catalog_2'].map(async (k) => {
    const r = await fetch(`${baseUrl}/${k}`, { headers: { 'Authorization': `Bearer ${CF_API_TOKEN}` } });
    return r.ok ? r.json() : [];
  }));
  return parts.flat();
}

async function saveToKV(newProducts, { keepPrevPrice = false } = {}) {
  console.log(`\n💾 Merging ${newProducts.length} scraped products with existing KV...`);
  const baseUrl = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/storage/kv/namespaces/${CF_KV_NAMESPACE}/values`;
  const headers = { 'Authorization': `Bearer ${CF_API_TOKEN}`, 'Content-Type': 'application/json' };

  // Load existing products from KV (both parts)
  const [r1, r2] = await Promise.all([
    fetch(`${baseUrl}/catalog_1`, { headers: { 'Authorization': `Bearer ${CF_API_TOKEN}` } }),
    fetch(`${baseUrl}/catalog_2`, { headers: { 'Authorization': `Bearer ${CF_API_TOKEN}` } }),
  ]);
  const existing1 = r1.ok ? await r1.json() : [];
  const existing2 = r2.ok ? await r2.json() : [];
  const existing = [...existing1, ...existing2];
  console.log(`  Existing: ${existing.length} products`);

  // Which suppliers were scraped this run
  const scrapedSuppliers = [...new Set(newProducts.map(p => p.supplier))];
  console.log('  Scraped suppliers:', scrapedSuppliers);

  const newByKey = new Map();
  for (const np of newProducts) if (!newByKey.has(productKey(np))) newByKey.set(productKey(np), np);

  // Merge: update existing, mark missing as אזל
  const merged = existing.map(p => {
    // Only update stock for suppliers that were scraped
    if (!scrapedSuppliers.includes(p.supplier)) return p;

    const found = newByKey.get(productKey(p));
    if (found) {
      // prevPriceNum: המחיר בסריקה הקודמת, כדי שהסנכרון יזהה קפיצה חשודה
      return { ...p, ...found, prevPriceNum: keepPrevPrice ? p.prevPriceNum : p.priceNum };
    } else {
      return { ...p, stock: 'אזל' }; // לא נמצא בסריקה = אזל
    }
  });

  // Add brand new products
  const mergedKeys = new Set(merged.map(productKey));
  for (const np of newProducts) {
    const key = productKey(np);
    if (!mergedKeys.has(key)) { merged.push(np); mergedKeys.add(key); }
  }

  console.log(`  Merged: ${merged.length} products (${merged.filter(p=>p.stock==='אזל').length} אזל)`);

  // Split and save
  const mid = Math.ceil(merged.length / 2);
  const [s1, s2] = await Promise.all([
    fetch(`${baseUrl}/catalog_1`, { method:'PUT', headers, body: JSON.stringify(merged.slice(0, mid)) }),
    fetch(`${baseUrl}/catalog_2`, { method:'PUT', headers, body: JSON.stringify(merged.slice(mid)) }),
  ]);

  if (s1.ok && s2.ok) {
    console.log('✅ Saved to KV successfully');
  } else {
    throw new Error('KV save failed');
  }

  const meta = { lastUpdate: new Date().toISOString(), count: merged.length,
    bySupplier: merged.reduce((a,p) => { a[p.supplier]=(a[p.supplier]||0)+1; return a; }, {}) };
  await fetch(`${baseUrl}/catalog_meta`, { method:'PUT', headers, body: JSON.stringify(meta) });
  console.log('📊 Stats:', meta.bySupplier);
}


async function main() {
  console.log('🚀 Starting catalog scrape:', new Date().toLocaleString('he-IL'));
  console.log(r2Configured()
    ? '🖼️  R2 מוגדר — תמונות סמיקום יועלו ל-' + R2_PUBLIC_URL
    : '⚠️  R2 לא מוגדר — תמונות סמיקום יישארו בכתובת המקורית (וייתכן שלא יעבדו מ-Railway)');

  // ── הרצה סלקטיבית ──
  // ONLY_SUPPLIERS=samsung (או samsung,atomic וכו') מריץ רק את הספקים
  // האלה — לא נוגע בשאר, ועדיין כותב ל-KV כרגיל (saveToKV ממילא מעדכן
  // רק ספקים שבאמת נסרקו בריצה הזו). בלי המשתנה — מריץ הכול, כמו תמיד.
  // שימושי כדי לרענן ספק אחד תוך שניות בלי לחכות לריצה המלאה (~שעתיים
  // בעיקר בגלל סמיקום). דוגמת הרצה מקומית:
  //   ONLY_SUPPLIERS=samsung node scraper.js
  const ONLY = (process.env.ONLY_SUPPLIERS || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  const shouldRun = (key) => ONLY.length === 0 || ONLY.includes(key);
  if (ONLY.length) console.log('⚡ הרצה סלקטיבית — רק:', ONLY.join(', '));

  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const allProducts = [];
  let detailsOnly = false;

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36');

    // Scrape each supplier
    if (shouldRun('cdata')) {
      const cdata = await scrapeCData(page);
      allProducts.push(...cdata);
    }

    if (shouldRun('morlevi')) {
      const morlevi = await scrapeMorelevi(page);
      allProducts.push(...morlevi);
    }

    if (shouldRun('amtel')) {
      const amtel = await scrapeAmtel(page);
      allProducts.push(...amtel);
    }

    if (shouldRun('techno')) {
      const techno = await scrapeTechnoRezef(page);
      allProducts.push(...techno);
    }

    if (shouldRun('atomic')) {
      const atomic = await scrapeAtomic(page);
      allProducts.push(...atomic);
    }

    if (shouldRun('semicom')) {
      const semicom = await scrapeSemicom(page, await loadExistingCatalog().catch(() => []));
      allProducts.push(...semicom);
    }

    // רק תיאור, מפרט ותמונות למוצרים שכבר בקטלוג, בלי סריקת קטגוריות (מהיר)
    if (ONLY.includes('semicom-details')) {
      const list = (await loadExistingCatalog()).filter((p) => p.supplier === 'Semicom' && p.stock !== 'אזל').map((p) => ({ ...p }));
      await page.goto('https://www.semicom.co.il/', { waitUntil: 'domcontentloaded', timeout: 60000 });
      await addSemicomDetails(page, list, list.map((p) => ({ ...p })));
      detailsOnly = true;
      allProducts.push(...list);
    }

    if (shouldRun('cms')) {
      const cms = await scrapeCMS(page);
      allProducts.push(...cms);
    }

    if (shouldRun('hareli')) {
      const hareli = await scrapeHareli(page);
      allProducts.push(...hareli);
    }

    if (shouldRun('samsung')) {
      const samsung = await scrapeSamsung(page);
      allProducts.push(...samsung);
    }

  } finally {
    await browser.close();
  }

  // Remove duplicates (ראו productKey)
  const seen = new Set();
  const unique = allProducts.filter(p => {
    const key = productKey(p);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  console.log(`\n📦 Total unique products: ${unique.length}`);

  // Save to KV
  await saveToKV(unique, { keepPrevPrice: detailsOnly });

  // סריקת מלאי ומחירים מלאה של סמיקום הסתיימה ונשמרה: מסמנים זאת במפתח קטן, ושרת
  // הניהול מסנכרן את החנות מיד כשהוא רואה אותו, במקום לחכות לשעה הקבועה של מחר.
  const semicomScanned = shouldRun('semicom') ? unique.filter((p) => p.supplier === 'Semicom') : [];
  if (semicomScanned.length) {
    try {
      const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/storage/kv/namespaces/${CF_KV_NAMESPACE}/values/semicom_scan`, {
        method: 'PUT', headers: { Authorization: `Bearer ${CF_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ at: new Date().toISOString(), total: semicomScanned.length, out: semicomScanned.filter((p) => p.stock === 'אזל').length }),
      });
      if (!r.ok) throw new Error('KV ' + r.status);
    } catch (e) { console.error('⚠️ סימון סיום סריקת סמיקום:', e.message); }
  }

  // אחרי השמירה, כדי שתקלה בתמונות לא תעכב מחירים
  const semicomNow = unique.some((p) => p.supplier === 'Semicom');
  if (semicomNow) {
    try { await uploadSemicomImages((await loadExistingCatalog()).filter((p) => p.supplier === 'Semicom')); }
    catch (e) { console.error('⚠️ העלאת תמונות סמיקום:', e.message); }
  }

  console.log('✅ Scrape complete!');
}

main().catch(e => {
  console.error('❌ Fatal error:', e);
  process.exit(1);
});
