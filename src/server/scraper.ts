import * as cheerio from 'cheerio';

export interface ScrapedData {
  seriesTitle: string;
  chapterTitle: string;
  url: string;
  imageUrls: string[];
  allChapters: { title: string; url: string }[];
}

const COMMON_AD_DOMAINS = [
  'disqus', 'histats', 'googleads', 'doubleclick', 'analytics', 
  'adsterra', 'monetag', 'exoclick', 'popads', 'banner', 'watermark',
  'patreon', 'paypal', 'discord', 'donation', 'promo', 'credit',
  'advertisement', 'outro', 'endcard', 'tresbaos'
];

const SCANLATION_CREDIT_KEYWORDS = [
  'translated by', 'uploaded by', 'discord.gg', 'patreon.com', 
  'join our discord', 'ko-fi.com', 'support us', 'end of chapter',
  'read on our website', 'scanlation', 'credit', 'credits', 'promo',
  'recruitment', 'we are hiring', 'cleaner', 'typesetter', 'redrawer',
  'support the artist', 'early access', 'stay ahead of the curve',
  'latest chapters directly', 'dont miss a single beat', 'link provided',
  'read only on', 'pay our staff', 'tresbaos'
];

export async function scrapeMangaUrl(rawUrl: string): Promise<ScrapedData> {
  let targetUrl = rawUrl.trim();
  if (!targetUrl.startsWith('http://') && !targetUrl.startsWith('https://')) {
    targetUrl = 'https://' + targetUrl;
  }

  const parsedUrl = new URL(targetUrl);
  const hostname = parsedUrl.hostname.toLowerCase();

  // 1. Specialized Handler: comix.to / comix.ws (same platform)
  if (hostname.includes('comix.to') || hostname.includes('comix.ws')) {
    return await scrapeComixTo(targetUrl);
  }

  // 2. Specialized Handler: weebcentral.com (official clean long-strip SSR)
  if (hostname.includes('weebcentral.com')) {
    return await scrapeWeebCentral(targetUrl);
  }

  // 3. Specialized Handler: roliascan.com
  if (hostname.includes('roliascan.com')) {
    return await scrapeRoLiScan(targetUrl);
  }

  // 4. Specialized Handler: mangadex.org
  if (hostname.includes('mangadex.org')) {
    return await scrapeMangaDex(targetUrl);
  }

  // 5. Specialized Handler: mangadna.com (clean chapter CDN strips only)
  if (hostname.includes('mangadna.com')) {
    return await scrapeMangaDna(targetUrl);
  }

  const origin = parsedUrl.origin;

  const headers: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Referer': origin + '/',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'same-origin',
  };

  let response: Response;
  try {
    response = await fetch(targetUrl, { headers, redirect: 'follow' });
  } catch (netErr: any) {
    throw new Error(`Could not reach the server at ${parsedUrl.hostname}. Please verify the URL or upload chapter images directly.`);
  }

  if (response.status === 403 || response.status === 503) {
    throw new Error(`This website (${parsedUrl.hostname}) is protected by bot protection. You can upload the chapter panels or .zip archive directly using the box below.`);
  }

  if (!response.ok) {
    throw new Error(`Failed to fetch webpage: HTTP ${response.status} ${response.statusText}`);
  }

  const html = await response.text();

  // Cloudflare HTML page check
  if (html.includes('cf-browser-verification') || html.includes('Just a moment...') || html.includes('challenge-running')) {
    throw new Error(`Cloudflare security challenge detected on ${parsedUrl.hostname}. Please upload chapter panels directly.`);
  }

  const $ = cheerio.load(html);

  // Extract titles
  let seriesTitle = $('meta[property="og:title"]').attr('content') || 
                    $('h1.entry-title').text().trim() || 
                    $('h1').first().text().trim() || 
                    $('title').text().trim() || 'Manga Chapter';

  // Clean series title
  seriesTitle = seriesTitle.replace(/(chapter|ch\.|raw|read online|free|scanlation|webtoon|manga|manhwa).*/i, '').trim() || seriesTitle;

  const chapterTitle = $('h1').text().trim() || 
                       $('.current-chapter').text().trim() || 
                       $('title').text().trim();

  // Find candidate reader containers common in manga/manhwa sites
  const readerSelectors = [
    '#readerarea',
    '.reading-content',
    '.page-break',
    '.chapter-content',
    '.container-chapter-reader',
    '.entry-content',
    '.vung-doc',
    '#chapter-video-frame',
    '.content-read',
    '.read-container',
    '.viewer-cnt',
    'div[id*="reader"]',
    'div[class*="reader"]'
  ];

  let rawImages: { src: string; alt: string }[] = [];

  for (const selector of readerSelectors) {
    const container = $(selector);
    if (container.length > 0) {
      container.find('img').each((_, el) => {
        const $el = $(el);
        const src = $el.attr('data-src') || 
                    $el.attr('data-lazy-src') || 
                    $el.attr('data-original') || 
                    $el.attr('data-url') || 
                    $el.attr('src') || '';
        const alt = $el.attr('alt') || '';
        if (src && !src.startsWith('data:image/svg')) {
          rawImages.push({ src: src.trim(), alt });
        }
      });
      if (rawImages.length >= 3) {
        break; // Found primary container
      }
    }
  }

  // Fallback 1: collect all large images on page
  if (rawImages.length === 0) {
    $('img').each((_, el) => {
      const $el = $(el);
      const src = $el.attr('data-src') || 
                  $el.attr('data-lazy-src') || 
                  $el.attr('data-original') || 
                  $el.attr('src') || '';
      const alt = $el.attr('alt') || '';
      if (src && !src.startsWith('data:image/svg')) {
        rawImages.push({ src: src.trim(), alt });
      }
    });
  }

  // Fallback 2: Check inside <script> tags for embedded JSON arrays (e.g. ts_reader.run, Next.js __NEXT_DATA__, pages array)
  if (rawImages.length === 0) {
    $('script').each((_, el) => {
      const scriptContent = $(el).html() || '';
      if (scriptContent.includes('.jpg') || scriptContent.includes('.png') || scriptContent.includes('.webp') || scriptContent.includes('images')) {
        // Look for ts_reader pattern used by many scanlation sites
        const tsMatch = scriptContent.match(/ts_reader\.run\((.*?)\);/s);
        if (tsMatch) {
          try {
            const data = JSON.parse(tsMatch[1]);
            const imgs = data.sources?.[0]?.images || [];
            if (Array.isArray(imgs)) {
              for (const imgUrl of imgs) {
                rawImages.push({ src: String(imgUrl), alt: '' });
              }
            }
          } catch {}
        }

        // Generic regex extraction for image links in script variables
        if (rawImages.length === 0 && scriptContent.includes('http')) {
          const urlRegex = /(https?:\/\/[^"'\s\\]+\.(?:jpe?g|png|webp|avif)(?:\?[^"'\s\\]*)?)/gi;
          let match;
          while ((match = urlRegex.exec(scriptContent)) !== null) {
            rawImages.push({ src: match[1], alt: '' });
          }
        }
      }
    });
  }

  // Filter and normalize URLs
  const cleanImageUrls: string[] = [];
  const seenUrls = new Set<string>();

  for (const item of rawImages) {
    let src = item.src;
    if (!src) continue;

    // Resolve relative URL
    if (src.startsWith('//')) {
      src = 'https:' + src;
    } else if (src.startsWith('/')) {
      src = origin + src;
    } else if (!src.startsWith('http://') && !src.startsWith('https://')) {
      try {
        src = new URL(src, targetUrl).href;
      } catch {
        continue;
      }
    }

    const lowerSrc = src.toLowerCase();
    const lowerAlt = item.alt.toLowerCase();

    // Check against ad domains and tiny icon filenames
    const isAd = COMMON_AD_DOMAINS.some(ad => lowerSrc.includes(ad) || lowerAlt.includes(ad));
    const isTinyOrLogo = lowerSrc.includes('logo') || 
                         lowerSrc.includes('avatar') || 
                         lowerSrc.includes('favicon') || 
                         lowerSrc.includes('badge') ||
                         lowerSrc.includes('1x1') ||
                         lowerSrc.includes('button');

    if (isAd || isTinyOrLogo) {
      continue;
    }

    // Filter common scanlation promo text in alt attribute or image path/filename
    const isCreditSlide = SCANLATION_CREDIT_KEYWORDS.some(kw => lowerAlt.includes(kw) || lowerSrc.includes(kw));
    if (isCreditSlide) {
      continue;
    }

    if (!seenUrls.has(src)) {
      seenUrls.add(src);
      cleanImageUrls.push(src);
    }
  }

  // Detect all chapters list on page if present (dropdown, list, next/prev)
  const allChapters: { title: string; url: string }[] = [];
  const seenChapterUrls = new Set<string>();

  const chapterSelectors = [
    'select.single-chapter-select option',
    'select[name*="chapter"] option',
    '.chapter-list a',
    '.wp-manga-chapter a',
    '.listing-chapters_wrap a',
    'ul.sub-chap a',
    '.select-chapter option'
  ];

  for (const selector of chapterSelectors) {
    $(selector).each((_, el) => {
      const $el = $(el);
      let href = $el.attr('value') || $el.attr('href') || '';
      let title = $el.text().trim();

      if (href && (href.startsWith('http') || href.startsWith('/'))) {
        if (href.startsWith('/')) {
          href = origin + href;
        }
        if (!seenChapterUrls.has(href)) {
          seenChapterUrls.add(href);
          allChapters.push({ title: title || `Chapter ${allChapters.length + 1}`, url: href });
        }
      }
    });
    if (allChapters.length > 0) break;
  }

  return {
    seriesTitle: seriesTitle || 'Comic Recap',
    chapterTitle: chapterTitle || 'Chapter 1',
    url: targetUrl,
    imageUrls: cleanImageUrls.map(img => img.startsWith('/api/proxy-image') ? img : `/api/proxy-image?url=${encodeURIComponent(img)}`),
    allChapters: allChapters.slice(0, 50) // Limit to top 50
  };
}

/**
 * Specialized Scraper for comix.to URLs
 * Extracts initial-data embedded metadata and maps to high-resolution chapters
 */
async function scrapeComixTo(targetUrl: string): Promise<ScrapedData> {
  const parsed = new URL(targetUrl);
  const siteHost = parsed.hostname.toLowerCase().includes('comix.ws') ? 'comix.ws' : 'comix.to';
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Referer': `https://${siteHost}/`
  };

  let initData: any = {};
  let mangaDetail: any = null;
  let isBlocked = false;
  let tokenBlocked = false;

  // Helper: fetch with timeout so VPN-blocked APIs fail fast instead of hanging
  const fetchWithTimeout = async (url: string, options: RequestInit = {}, timeoutMs = 8000) => {
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(id);
    }
  };

  try {
    const res = await fetchWithTimeout(targetUrl, { headers });
    if (!res.ok) {
      if (res.status === 403 || res.status === 503 || res.status === 522) {
        isBlocked = true;
      } else {
        throw new Error(`Failed to load ${siteHost} page (HTTP ${res.status})`);
      }
    } else {
      const html = await res.text();
      // Legacy format: <script type="application/json" id="initial-data">...</script>
      const legacyMatch = html.match(/<script type="application\/json" id="initial-data">([\s\S]*?)<\/script>/);
      if (legacyMatch) {
        initData = JSON.parse(legacyMatch[1]);
      } else {
        // Modern format (comix.ws / updated comix.to): inline <script>{"page":"manga"|"read","queries":{...}}</script>
        const modernMatch = html.match(/<script[^>]*>(\s*\{"page":"(?:manga|read)"[\s\S]*?\})\s*<\/script>/);
        if (modernMatch) {
          initData = JSON.parse(modernMatch[1]);
        }
      }
      for (const k in initData.queries || {}) {
        if (k.includes('manga') && k.includes('detail')) {
          mangaDetail = initData.queries[k];
          break;
        }
      }

      // Probe /api/v1 when pages aren't embedded (newer comix.ws / comix.to builds require an anti-bot token)
      const hasEmbeddedPages = Array.isArray(initData.read?.pages) && initData.read.pages.length > 0;
      if (!hasEmbeddedPages && mangaDetail?.hid) {
        try {
          const probe = await fetchWithTimeout(
            `https://${siteHost}/api/v1/manga/${encodeURIComponent(String(mangaDetail.hid))}/chapters?limit=5&page=1`,
            { headers: { ...headers, Accept: 'application/json' } },
            6000
          );
          if (probe.status === 403) {
            const body = await probe.text().catch(() => '');
            if (body.includes('missing_token') || body.includes('Missing token')) {
              tokenBlocked = true;
              isBlocked = true;
            }
          }
        } catch {
          // Leave fallback flow to handle network errors
        }
      }
    }
  } catch (err: any) {
    if (!isBlocked) {
      isBlocked = true; // network error or parsing error, fallback to slug
    }
  }

  let seriesTitle = mangaDetail?.title;

  if (isBlocked && !seriesTitle) {
    // Fallback: extract title from URL slug (e.g. z0l20-god-level-assassin...)
    const titleSlug = targetUrl.split('/title/')[1]?.split('/')[0];
    if (titleSlug) {
       seriesTitle = titleSlug.replace(/^[a-z0-9]+-/i, '').replace(/-/g, ' ');
       seriesTitle = seriesTitle.charAt(0).toUpperCase() + seriesTitle.slice(1);
    } else {
       throw new Error(`This website (comix.to) is currently protected by Cloudflare or offline. Please use a MangaDex URL or upload the chapter panels directly.`);
    }
  }
  
  if (!seriesTitle) {
    seriesTitle = 'God-level Assassin, I\'m the Shadow';
  }
  const read = initData.read || {};

  // Extract target chapter number from URL or read state
  // Supports formats: chapter-1, chapter-1.5, ch0-123, ch1-456, /chapter/1, etc.
  let targetChapterNum = '1';
  const chMatch = targetUrl.match(/chapter-([0-9.]+)/i) ||
                  targetUrl.match(/[/-]ch([0-9.]+)(?:-|$)/i) ||
                  targetUrl.match(/[/-]([0-9]+(?:\.[0-9]+)?)(?:-|$)/i);
  if (chMatch) {
    targetChapterNum = chMatch[1];
  } else if (read.chapterNumber) {
    targetChapterNum = String(read.chapterNumber);
  }

  // ── PRIMARY: Extract chapter images directly from comix.to's initData.read.pages ──
  const comixPages = read.pages || [];
  if (Array.isArray(comixPages) && comixPages.length > 0) {
    const rawPages = comixPages.map((p: any) => p.url || p.image || p.src || '').filter(Boolean);
    if (rawPages.length > 0) {
      return {
        seriesTitle,
        chapterTitle: read.chapterTitle || `Chapter ${targetChapterNum}`,
        url: targetUrl,
        imageUrls: rawPages.map((img: string) => `/api/proxy-image?url=${encodeURIComponent(img)}`),
        allChapters: [{ title: `Chapter ${targetChapterNum}`, url: targetUrl }]
      };
    }
  }

  // ── Fail loudly if blocked by missing_token BEFORE fuzzy MangaDex search (avoids wrong-series matches!) ──
  if (tokenBlocked) {
    throw new Error(
      `${siteHost} protects its chapter list and image APIs (/api/v1/...) with a browser-generated anti-bot token (missing_token). ` +
      `Use a direct source like weebcentral.com or roliascan.com (or upload chapter panels directly) instead.`
    );
  }

  // ── FALLBACK 1: Try MangaDex (with timeouts so VPN blocks don't hang) ──
  let mdId: string | null = null;
  if (mangaDetail?.links?.md) {
    const parts = mangaDetail.links.md.split('/title/');
    if (parts[1]) mdId = parts[1].split('/')[0];
  }

  if (!mdId) {
    const cleanSearch = seriesTitle.replace(/[^\w\s]/gi, ' ').trim();
    try {
      const searchRes = await fetchWithTimeout(`https://api.mangadex.org/manga?title=${encodeURIComponent(cleanSearch)}&limit=1`);
      if (searchRes.ok) {
        const searchJson = await searchRes.json();
        mdId = searchJson.data?.[0]?.id || null;
      }
    } catch {}
  }

  if (mdId) {
    try {
      const feedRes = await fetchWithTimeout(`https://api.mangadex.org/manga/${mdId}/feed?translatedLanguage[]=en&order[chapter]=asc&limit=100`);
      if (feedRes.ok) {
        const feedJson = await feedRes.json();
        const chaptersList = (feedJson.data || []).map((c: any) => ({
          title: `Chapter ${c.attributes?.chapter || '?'}${c.attributes?.title ? ': ' + c.attributes.title : ''}`,
          url: `https://mangadex.org/chapter/${c.id}`,
          id: c.id,
          chapter: c.attributes?.chapter
        }));

        if (chaptersList.length > 0) {
          // Find chapter: prefer exact match (string or numeric), fall back to numeric comparison for decimals like "1.5" and special chapters like "0"
          const targetChapterNumFloat = parseFloat(targetChapterNum);
          const targetCh = (chaptersList.find((c: any) => {
            const chapterNum = c.chapter;
            // Use typeof check to allow 0, but reject null/undefined/empty
            if (typeof chapterNum === 'undefined' || chapterNum === null) return false;
            // Check string equality first (handles "1.5" matching "1.5")
            if (String(chapterNum) === targetChapterNum) return true;
            // Fall back to numeric equality (handles 1.5 matching 1.5 as number, 0 matching 0)
            if (!isNaN(targetChapterNumFloat) && !isNaN(parseFloat(String(chapterNum)))) {
              return parseFloat(String(chapterNum)) === targetChapterNumFloat;
            }
            return false;
          }) || chaptersList[0]);
          const atHomeRes = await fetchWithTimeout(`https://api.mangadex.org/at-home/server/${targetCh.id}`);
          if (atHomeRes.ok) {
            const atHomeJson = await atHomeRes.json();
            const rawPages = (atHomeJson.chapter?.data || []).map((file: string) =>
              `${atHomeJson.baseUrl}/data/${atHomeJson.chapter.hash}/${file}`
            );

            if (rawPages.length > 0) {
              return {
                seriesTitle,
                chapterTitle: targetCh.title,
                url: targetUrl,
                imageUrls: rawPages.map((img: string) => `/api/proxy-image?url=${encodeURIComponent(img)}`),
                allChapters: chaptersList.map((c: any) => ({ title: c.title, url: c.url }))
              };
            }
          }
        }
      }
    } catch (apiErr: any) {
      console.warn('MangaDex integration fallback:', apiErr.message);
    }
  }

  // ── FALLBACK 2: Poster image only (last resort) ──
  const posterUrl = mangaDetail?.poster?.large || mangaDetail?.poster?.medium;
  const fallbackImages = posterUrl ? [`/api/proxy-image?url=${encodeURIComponent(posterUrl)}`] : [];

  if (isBlocked && (!mdId || fallbackImages.length === 0)) {
     throw new Error(`Failed to bypass ${siteHost} Cloudflare block. MangaDex fallback also failed. Use weebcentral.com, roliascan.com, MangaDex, or upload chapter panels directly.`);
  }

  return {
    seriesTitle,
    chapterTitle: `Chapter ${targetChapterNum}`,
    url: targetUrl,
    imageUrls: fallbackImages,
    allChapters: [{ title: `Chapter ${targetChapterNum}`, url: targetUrl }]
  };
}

/**
 * Specialized Scraper for MangaDex URLs
 */
async function scrapeMangaDex(targetUrl: string): Promise<ScrapedData> {
  // Helper: fetch with timeout
  const fetchWithTimeout = async (url: string, options: RequestInit = {}, timeoutMs = 8000) => {
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(id);
    }
  };

  const parsed = new URL(targetUrl);
  const path = parsed.pathname;

  // Chapter URL: /chapter/:id
  if (path.includes('/chapter/')) {
    const chapterId = path.split('/chapter/')[1]?.split('/')[0];
    if (!chapterId) throw new Error('Invalid MangaDex chapter URL');

    const chInfoRes = await fetchWithTimeout(`https://api.mangadex.org/chapter/${chapterId}?includes[]=manga`);
    const chInfo = await chInfoRes.json();
    const chapterNum = chInfo.data?.attributes?.chapter || '1';
    const mangaRel = chInfo.data?.relationships?.find((r: any) => r.type === 'manga');
    const mangaTitle = mangaRel?.attributes?.title?.en || 'Manga Chapter';

    const atHomeRes = await fetchWithTimeout(`https://api.mangadex.org/at-home/server/${chapterId}`);
    const atHomeJson = await atHomeRes.json();
    const pages = (atHomeJson.chapter?.data || []).map((f: string) =>
      `/api/proxy-image?url=${encodeURIComponent(atHomeJson.baseUrl + '/data/' + atHomeJson.chapter.hash + '/' + f)}`
    );

    return {
      seriesTitle: mangaTitle,
      chapterTitle: `Chapter ${chapterNum}`,
      url: targetUrl,
      imageUrls: pages,
      allChapters: [{ title: `Chapter ${chapterNum}`, url: targetUrl }]
    };
  }

  // Title URL: /title/:id
  if (path.includes('/title/')) {
    const mangaId = path.split('/title/')[1]?.split('/')[0];
    const mRes = await fetchWithTimeout(`https://api.mangadex.org/manga/${mangaId}`);
    const mJson = await mRes.json();
    const seriesTitle = mJson.data?.attributes?.title?.en || Object.values(mJson.data?.attributes?.title || {})[0] || 'Manga';

    const feedRes = await fetchWithTimeout(`https://api.mangadex.org/manga/${mangaId}/feed?translatedLanguage[]=en&order[chapter]=asc&limit=100`);
    const feedJson = await feedRes.json();
    const chapters = (feedJson.data || []).map((c: any) => ({
      title: `Chapter ${c.attributes?.chapter || '?'}${c.attributes?.title ? ': ' + c.attributes.title : ''}`,
      url: `https://mangadex.org/chapter/${c.id}`,
      id: c.id
    }));

    if (chapters.length === 0) {
      throw new Error('No English chapters found for this MangaDex title.');
    }

    const firstCh = chapters[0];
    const atHomeRes = await fetch(`https://api.mangadex.org/at-home/server/${firstCh.id}`);
    const atHomeJson = await atHomeRes.json();
    const pages = (atHomeJson.chapter?.data || []).map((f: string) => 
      `/api/proxy-image?url=${encodeURIComponent(atHomeJson.baseUrl + '/data/' + atHomeJson.chapter.hash + '/' + f)}`
    );

    return {
      seriesTitle,
      chapterTitle: firstCh.title,
      url: targetUrl,
      imageUrls: pages,
      allChapters: chapters.map((c: any) => ({ title: c.title, url: c.url }))
    };
  }

  throw new Error('Unsupported MangaDex URL format. Use /title/:id or /chapter/:id');
}

/**
 * Specialized Scraper for mangadna.com chapter URLs
 * Extracts only real chapter CDN strips (cdn*.mangadna.com/chapters/...) so logos,
 * loading GIFs, and sidebar recommendation thumbnails never leak into scenes.
 */
async function scrapeMangaDna(targetUrl: string): Promise<ScrapedData> {
  const headers: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Referer': 'https://mangadna.com/'
  };
  const res = await fetch(targetUrl, { headers });
  if (!res.ok) {
    throw new Error(`Failed to fetch mangadna.com chapter (HTTP ${res.status})`);
  }
  const html = await res.text();
  const $ = cheerio.load(html);
  const titleText = $('meta[property="og:title"]').attr('content') || $('h1').first().text().trim() || $('title').text().trim();
  const chMatch = targetUrl.match(/chapter-([0-9.]+)/i);
  const chNum = chMatch ? chMatch[1] : '?';
  const seriesTitle = titleText.replace(/\s*[-–|]\s*chapter.*/i, '').replace(/chapter\s*[0-9.]+.*/i, '').trim() || 'Manga';
  const seen = new Set<string>();
  const raw: string[] = [];
  for (const m of html.matchAll(/https:\/\/cdn[0-9]*\.mangadna\.com\/chapters\/[^"'\s>]+/gi)) {
    const u = m[0];
    if (!seen.has(u)) {
      seen.add(u);
      raw.push(u);
    }
  }
  raw.sort((a, b) => {
    const na = Number(a.match(/\/(\d+)-[^/]+$/)?.[1] ?? 9999);
    const nb = Number(b.match(/\/(\d+)-[^/]+$/)?.[1] ?? 9999);
    return na - nb;
  });
  return {
    seriesTitle,
    chapterTitle: `Chapter ${chNum}`,
    url: targetUrl,
    imageUrls: raw.map(u => `/api/proxy-image?url=${encodeURIComponent(u)}`),
    allChapters: [{ title: `Chapter ${chNum}`, url: targetUrl }]
  };
}

/**
 * Rank scanlation/upload rows so deduplication prefers official, higher-quality,
 * lower-watermark sources over low-quality or ad-heavy uploads.
 */
function scoreChapterCandidate(c: {
  group_name?: string | null;
  official?: boolean;
  likes?: string | number | null;
  language?: string | null;
}): number {
  let score = 0;
  if (c.official) score += 1000;
  const g = String(c.group_name || '').toLowerCase();
  if (g.includes('official') || g.includes('webtoon')) score += 500;
  if (g.includes('low quality')) score -= 300;
  if (g.includes('demonic')) score -= 120;
  if (g.includes('watermark')) score -= 150;
  if (!c.language || c.language.toLowerCase() === 'en') score += 50;
  const likes = Number(c.likes || 0);
  if (Number.isFinite(likes)) score += Math.min(likes, 100);
  return score;
}

function dedupeChaptersByNumber<T extends {
  chapterNum: string;
  group_name?: string | null;
  official?: boolean;
  likes?: string | number | null;
  language?: string | null;
}>(rows: T[]): T[] {
  const best = new Map<string, T>();
  for (const row of rows) {
    const numKey = String(Number(row.chapterNum));
    if (numKey === 'NaN') continue;
    const prev = best.get(numKey);
    if (!prev || scoreChapterCandidate(row) > scoreChapterCandidate(prev)) {
      best.set(numKey, row);
    }
  }
  return [...best.values()].sort((a, b) => Number(a.chapterNum) - Number(b.chapterNum));
}

/**
 * Specialized Scraper for weebcentral.com URLs
 * Supports both series pages (/series/:id/:slug) and chapter pages (/chapters/:id)
 * with clean official long-strip images and deduplicated chapter lists.
 */
async function scrapeWeebCentral(targetUrl: string): Promise<ScrapedData> {
  const headers: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Referer': 'https://weebcentral.com/'
  };

  const seriesMatch = targetUrl.match(/weebcentral\.com\/series\/([A-Z0-9]+)(?:\/([^/?#]+))?/i);
  const chapterMatch = targetUrl.match(/weebcentral\.com\/chapters\/([A-Z0-9]+)/i);

  const fetchChapterList = async (seriesId: string, seriesReferer: string) => {
    const res = await fetch(`https://weebcentral.com/series/${encodeURIComponent(seriesId)}/full-chapter-list`, {
      headers: { ...headers, Referer: seriesReferer }
    });
    if (!res.ok) return [];
    const html = await res.text();
    const raw: { title: string; url: string; chapterNum: string; official: boolean }[] = [];
    const blocks = html.matchAll(/<a href="(\/chapters\/[^"]+)"[\s\S]*?<\/a>/g);
    for (const m of blocks) {
      const chunk = m[0];
      const official = chunk.includes('chapter-badge-official');
      const titleMatch = chunk.match(/<span class="">\s*([^<]+?)\s*<\/span>/);
      const title = titleMatch
        ? titleMatch[1].trim()
        : chunk.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const numMatch = title.match(/(\d+(?:\.\d+)?)/);
      if (!numMatch) continue;
      raw.push({
        title,
        url: `https://weebcentral.com${m[1]}`,
        chapterNum: numMatch[1],
        official
      });
    }
    return dedupeChaptersByNumber(raw).map(c => ({ title: c.title, url: c.url }));
  };

  if (seriesMatch) {
    const seriesId = seriesMatch[1];
    const pageRes = await fetch(targetUrl, { headers });
    const pageHtml = pageRes.ok ? await pageRes.text() : '';
    const $ = cheerio.load(pageHtml);
    const seriesTitle = $('h1').first().text().trim() ||
      $('meta[property="og:title"]').attr('content')?.trim() ||
      (seriesMatch[2] || '').replace(/-/g, ' ') ||
      'WeebCentral Series';
    const allChapters = await fetchChapterList(seriesId, targetUrl);
    return {
      seriesTitle,
      chapterTitle: allChapters[0]?.title || seriesTitle,
      url: targetUrl,
      imageUrls: [],
      allChapters
    };
  }

  if (chapterMatch) {
    const chapterId = chapterMatch[1];
    const chUrl = `https://weebcentral.com/chapters/${chapterId}`;
    const [pageRes, imgRes] = await Promise.all([
      fetch(chUrl, { headers }),
      fetch(`${chUrl}/images?is_prev=False&current_page=1&reading_style=long_strip`, {
        headers: { ...headers, Referer: chUrl }
      })
    ]);
    if (!imgRes.ok) {
      throw new Error(`Failed to fetch WeebCentral chapter images (HTTP ${imgRes.status})`);
    }
    const pageHtml = pageRes.ok ? await pageRes.text() : '';
    const imgHtml = await imgRes.text();
    const $page = cheerio.load(pageHtml);
    const seriesAnchor = $page('a[href*="/series/"]').filter((_, el) => {
      const h = $page(el).attr('href') || '';
      return /\/series\/[A-Z0-9]{10,}/i.test(h);
    }).first();
    const seriesLink = seriesAnchor.attr('href') || '';
    const pageTitle = $page('title').text().trim();
    const seriesTitle = seriesAnchor.text().trim() ||
      pageTitle.split('|')[0]?.trim() ||
      'WeebCentral Series';
    const chapterTitle = pageTitle.match(/(Episode|Chapter)\s*\d+(?:\.\d+)?/i)?.[0] ||
      pageTitle ||
      `Chapter`;

    const $imgs = cheerio.load(imgHtml);
    const seen = new Set<string>();
    const imageUrls: string[] = [];
    $imgs('img').each((_, el) => {
      let src = ($imgs(el).attr('src') || $imgs(el).attr('data-src') || '').trim();
      if (!src || src.startsWith('data:') || src.includes('/static/')) return;
      if (src.startsWith('//')) src = 'https:' + src;
      else if (src.startsWith('/')) src = 'https://weebcentral.com' + src;
      const lower = src.toLowerCase();
      if (COMMON_AD_DOMAINS.some(d => lower.includes(d))) return;
      if (!seen.has(src)) {
        seen.add(src);
        imageUrls.push(`/api/proxy-image?url=${encodeURIComponent(src)}`);
      }
    });

    const sidMatch = seriesLink.match(/\/series\/([A-Z0-9]+)/i);
    const allChapters = sidMatch
      ? await fetchChapterList(sidMatch[1], seriesLink.startsWith('http') ? seriesLink : `https://weebcentral.com${seriesLink}`)
      : [{ title: chapterTitle, url: chUrl }];

    return {
      seriesTitle,
      chapterTitle,
      url: chUrl,
      imageUrls,
      allChapters
    };
  }

  return await scrapeGenericMangaUrl(targetUrl);
}

/**
 * Specialized Scraper for roliascan.com URLs
 * Handles series pages (/manga/:slug/) and chapter pages (ch0-XX, ch1-XX)
 * Uses /auth/manga-chapters and /auth/chapter-content with duplicate-group deduplication.
 */
async function scrapeRoLiScan(targetUrl: string): Promise<ScrapedData> {
  const headers: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'application/json',
    'Accept-Language': 'en-US,en;q=0.9',
    'Referer': 'https://roliascan.com/',
  };

  const fetchFullChaptersByMangaId = async (mangaId: string): Promise<{ title: string; url: string }[]> => {
    try {
      const res = await fetch(`https://roliascan.com/auth/manga-chapters?manga_id=${encodeURIComponent(mangaId)}`, { headers });
      if (!res.ok) return [];
      const data = await res.json().catch(() => ({}));
      if (!data.success || !Array.isArray(data.chapters)) return [];
      const mapped: Array<{
        chapterNum: string;
        title: string;
        url: string;
        group_name: string | null;
        likes: number;
        language: string;
      }> = data.chapters
        .filter((c: any) => c?.url && c?.chapter !== undefined && c?.chapter !== null)
        .map((c: any) => ({
          chapterNum: String(c.chapter),
          title: `Chapter ${c.chapter}${c.group_name ? ` [${c.group_name}]` : ''}`,
          url: String(c.url),
          group_name: c.group_name || null,
          likes: c.likes || 0,
          language: c.language || 'en'
        }));
      return dedupeChaptersByNumber(mapped).map(c => ({ title: c.title, url: c.url }));
    } catch {
      return [];
    }
  };

  // Extract chapter ID and number from URL
  const urlParts = targetUrl.match(/ch(\d+(?:\.\d+)?)-(\d+)/);
  const chapterId = urlParts ? urlParts[2] : null;
  const targetChapterNum = urlParts ? urlParts[1] : '1';

  // Support series pages (/manga/:slug/) by loading /auth/manga-chapters?manga_id=...
  if (!chapterId) {
    if (/\/manga\/[^/?#]+/i.test(targetUrl)) {
      const pageRes = await fetch(targetUrl, { headers: { ...headers, Accept: 'text/html' } });
      if (pageRes.ok) {
        const html = await pageRes.text();
        const mangaIdMatch = html.match(/data-manga-id="(\d+)"/);
        const $ = cheerio.load(html);
        const seriesTitle = $('h1').first().text().trim() ||
          $('meta[property="og:title"]').attr('content')?.trim() ||
          'Manga';
        if (mangaIdMatch) {
          const allChapters = await fetchFullChaptersByMangaId(mangaIdMatch[1]);
          if (allChapters.length > 0) {
            return {
              seriesTitle,
              chapterTitle: allChapters[0].title,
              url: targetUrl,
              imageUrls: [],
              allChapters
            };
          }
        }
      }
    }
    return await scrapeGenericMangaUrl(targetUrl);
  }

  // Fetch chapter content from API
  let apiResponse: Response;
  try {
    apiResponse = await fetch(`https://roliascan.com/auth/chapter-content?chapter_id=${chapterId}`, { headers });
  } catch (netErr: any) {
    throw new Error(`Could not reach roliascan.com API. Please verify the URL or upload chapter images directly.`);
  }

  if (!apiResponse.ok) {
    if (apiResponse.status === 403 || apiResponse.status === 401) {
      throw new Error(`Authentication required for this chapter. You can upload the chapter images directly.`);
    }
    throw new Error(`Failed to fetch chapter content: HTTP ${apiResponse.status} ${apiResponse.statusText}`);
  }

  const apiData = await apiResponse.json().catch(() => ({}));

  if (!apiData.success || !apiData.images || apiData.images.length === 0) {
    // Fallback to generic scraping
    return await scrapeGenericMangaUrl(targetUrl);
  }

  // Fetch page to get series title
  let htmlResponse: Response | undefined;
  try {
    htmlResponse = await fetch(targetUrl, { headers: { ...headers, 'Accept': 'text/html' } });
  } catch {
    // Continue without series title
  }

  const html = await htmlResponse?.text().catch(() => '') || '';

  const $ = cheerio.load(html);

  // Extract series title
  let seriesTitle = $('meta[property="og:title"]').attr('content') ||
                    $('h1').first().text().trim() ||
                    $('title').text().trim() || 'Manga';

  // Clean series title
  seriesTitle = seriesTitle.replace(/\s*[:\-–]\s*ch\d+[^\n\r]*/i, '').trim();
  seriesTitle = seriesTitle.replace(/(chapter|ch\.|raw|read online|free|scanlation|webtoon|manga|manhwa).*/i, '').trim();

  // Extract chapter title
  const pageTitle = $('title').text().trim();
  const chapterTitle = pageTitle || `Chapter ${targetChapterNum}`;

  // Process images
  const cleanImageUrls: string[] = [];
  const seenUrls = new Set<string>();

  for (const imgUrl of apiData.images) {
    let img = imgUrl;

    // Handle escaped JSON strings (from API response)
    if (img.includes('\\')) {
      img = img.replace(/\\\\/g, '\\').replace(/\\"/g, '"');
    }

    // Resolve relative URLs
    if (img.startsWith('//')) {
      img = 'https:' + img;
    } else if (img.startsWith('/')) {
      img = 'https://roliascan.com' + img;
    }

    if (!seenUrls.has(img)) {
      seenUrls.add(img);
      cleanImageUrls.push(`/api/proxy-image?url=${encodeURIComponent(img)}`);
    }
  }

  // Fetch full deduplicated chapters list when manga_id is present; fallback to HTML select
  let allChapters: { title: string; url: string }[] = [];
  const mangaIdMatch = html.match(/data-manga-id="(\d+)"/);
  if (mangaIdMatch) {
    allChapters = await fetchFullChaptersByMangaId(mangaIdMatch[1]);
  }
  if (allChapters.length === 0) {
    const chapterSelect = $('select[name*="chapter"] option, .chapter-list a, .wp-manga-chapter a');
    chapterSelect.each((_, el) => {
      const $el = $(el);
      let href = $el.attr('value') || $el.attr('href') || '';
      const title = $el.text().trim();

      if (href && (href.startsWith('http') || href.startsWith('/'))) {
        if (href.startsWith('/')) {
          href = 'https://roliascan.com' + href;
        }
        if (title) {
          allChapters.push({ title, url: href });
        }
      }
    });
  }

  return {
    seriesTitle: seriesTitle || 'Manga Recap',
    chapterTitle: chapterTitle,
    url: targetUrl,
    imageUrls: cleanImageUrls,
    allChapters
  };
}

/**
 * Generic manga URL scraper (fallback for sites without specialized handlers)
 */
async function scrapeGenericMangaUrl(rawUrl: string): Promise<ScrapedData> {
  let targetUrl = rawUrl.trim();
  if (!targetUrl.startsWith('http://') && !targetUrl.startsWith('https://')) {
    targetUrl = 'https://' + targetUrl;
  }

  const parsedUrl = new URL(targetUrl);
  const origin = parsedUrl.origin;

  const headers: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Referer': origin + '/',
  };

  let response: Response;
  try {
    response = await fetch(targetUrl, { headers, redirect: 'follow' });
  } catch (netErr: any) {
    throw new Error(`Could not reach the server at ${parsedUrl.hostname}. Please verify the URL or upload chapter images directly.`);
  }

  if (response.status === 403 || response.status === 503) {
    throw new Error(`This website (${parsedUrl.hostname}) is protected by bot protection. You can upload the chapter panels or .zip archive directly using the box below.`);
  }

  if (!response.ok) {
    throw new Error(`Failed to fetch webpage: HTTP ${response.status} ${response.statusText}`);
  }

  const html = await response.text();

  // Cloudflare check
  if (html.includes('cf-browser-verification') || html.includes('Just a moment...') || html.includes('challenge-running')) {
    throw new Error(`Cloudflare security challenge detected on ${parsedUrl.hostname}. Please upload chapter panels directly.`);
  }

  const $ = cheerio.load(html);

  // Extract titles
  let seriesTitle = $('meta[property="og:title"]').attr('content') ||
                    $('h1.entry-title').text().trim() ||
                    $('h1').first().text().trim() ||
                    $('title').text().trim() || 'Manga Chapter';

  // Clean series title
  seriesTitle = seriesTitle.replace(/(chapter|ch\.|raw|read online|free|scanlation|webtoon|manga|manhwa).*/i, '').trim() || seriesTitle;

  const chapterTitle = $('h1').text().trim() ||
                       $('.current-chapter').text().trim() ||
                       $('title').text().trim();

  // Find candidate reader containers
  const readerSelectors = [
    '#readerarea',
    '.reading-content',
    '.page-break',
    '.chapter-content',
    '.container-chapter-reader',
    '.entry-content',
    '.vung-doc',
    '#chapter-video-frame',
    '.content-read',
    '.read-container',
    '.viewer-cnt',
    'div[id*="reader"]',
    'div[class*="reader"]'
  ];

  let rawImages: { src: string; alt: string }[] = [];

  for (const selector of readerSelectors) {
    const container = $(selector);
    if (container.length > 0) {
      container.find('img').each((_, el) => {
        const $el = $(el);
        const src = $el.attr('data-src') ||
                    $el.attr('data-lazy-src') ||
                    $el.attr('data-original') ||
                    $el.attr('data-url') ||
                    $el.attr('src') || '';
        const alt = $el.attr('alt') || '';
        if (src && !src.startsWith('data:image/svg')) {
          rawImages.push({ src: src.trim(), alt });
        }
      });
      if (rawImages.length >= 3) {
        break;
      }
    }
  }

  // Fallback 1: collect all large images on page
  if (rawImages.length === 0) {
    $('img').each((_, el) => {
      const $el = $(el);
      const src = $el.attr('data-src') ||
                  $el.attr('data-lazy-src') ||
                  $el.attr('data-original') ||
                  $el.attr('src') || '';
      const alt = $el.attr('alt') || '';
      if (src && !src.startsWith('data:image/svg')) {
        rawImages.push({ src: src.trim(), alt });
      }
    });
  }

  // Filter and normalize URLs
  const cleanImageUrls: string[] = [];
  const seenUrls = new Set<string>();

  for (const item of rawImages) {
    let src = item.src;
    if (!src) continue;

    // Resolve relative URL
    if (src.startsWith('//')) {
      src = 'https:' + src;
    } else if (src.startsWith('/')) {
      src = origin + src;
    } else if (!src.startsWith('http://') && !src.startsWith('https://')) {
      try {
        src = new URL(src, targetUrl).href;
      } catch {
        continue;
      }
    }

    const lowerSrc = src.toLowerCase();
    const lowerAlt = item.alt.toLowerCase();

    // Filter out ads and tiny images
    const isAd = COMMON_AD_DOMAINS.some(ad => lowerSrc.includes(ad) || lowerAlt.includes(ad));
    const isTinyOrLogo = lowerSrc.includes('logo') ||
                         lowerSrc.includes('avatar') ||
                         lowerSrc.includes('favicon') ||
                         lowerSrc.includes('badge') ||
                         lowerSrc.includes('1x1') ||
                         lowerSrc.includes('button');

    if (isAd || isTinyOrLogo) {
      continue;
    }

    // Filter scanlation promo text
    const isCreditSlide = SCANLATION_CREDIT_KEYWORDS.some(kw => lowerAlt.includes(kw) || lowerSrc.includes(kw));
    if (isCreditSlide) {
      continue;
    }

    if (!seenUrls.has(src)) {
      seenUrls.add(src);
      cleanImageUrls.push(src);
    }
  }

  // Detect all chapters list
  const allChapters: { title: string; url: string }[] = [];
  const seenChapterUrls = new Set<string>();

  const chapterSelectors = [
    'select.single-chapter-select option',
    'select[name*="chapter"] option',
    '.chapter-list a',
    '.wp-manga-chapter a',
    '.listing-chapters_wrap a',
    'ul.sub-chap a',
    '.select-chapter option'
  ];

  for (const selector of chapterSelectors) {
    $(selector).each((_, el) => {
      const $el = $(el);
      let href = $el.attr('value') || $el.attr('href') || '';
      let title = $el.text().trim();

      if (href && (href.startsWith('http') || href.startsWith('/'))) {
        if (href.startsWith('/')) {
          href = origin + href;
        }
        if (!seenChapterUrls.has(href)) {
          seenChapterUrls.add(href);
          allChapters.push({ title: title || `Chapter ${allChapters.length + 1}`, url: href });
        }
      }
    });
    if (allChapters.length > 0) break;
  }

  return {
    seriesTitle: seriesTitle || 'Comic Recap',
    chapterTitle: chapterTitle || 'Chapter 1',
    url: targetUrl,
    imageUrls: cleanImageUrls.map(img => img.startsWith('/api/proxy-image') ? img : `/api/proxy-image?url=${encodeURIComponent(img)}`),
    allChapters: allChapters.slice(0, 50)
  };
}
