import type { Request, Response } from 'express';

// In-memory cache for fast repeated panel rendering
const imageCache = new Map<string, { buffer: Buffer; contentType: string; timestamp: number }>();
const MAX_CACHE_ITEMS = 150;

export async function handleProxyImage(req: Request, res: Response) {
  let imageUrl = req.query.url as string;
  if (!imageUrl) {
    return res.status(400).send('Missing url query parameter');
  }

  // Safely unwrap if url is nested inside another proxy-image param
  while (imageUrl.includes('/api/proxy-image') || imageUrl.includes('url=')) {
    const match = imageUrl.match(/[?&]url=([^&]+)/);
    if (match) {
      try {
        imageUrl = decodeURIComponent(match[1]);
      } catch {
        break;
      }
    } else {
      break;
    }
  }

  try {
    const targetUrl = new URL(imageUrl);
    const cacheKey = imageUrl;

    // Check cache
    const cached = imageCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < 1000 * 60 * 60 * 2) {
      res.setHeader('Content-Type', cached.contentType);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('Access-Control-Allow-Origin', '*');
      return res.send(cached.buffer);
    }

    const headers: Record<string, string> = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Referer': targetUrl.origin + '/',
      'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    };

    const imageResponse = await fetch(imageUrl, { headers });
    if (!imageResponse.ok) {
      return res.status(imageResponse.status).send(`Failed to fetch image: ${imageResponse.statusText}`);
    }

    const contentType = imageResponse.headers.get('content-type') || 'image/jpeg';
    const arrayBuffer = await imageResponse.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // Save in cache (evict oldest if full)
    if (imageCache.size >= MAX_CACHE_ITEMS) {
      const oldestKey = imageCache.keys().next().value;
      if (oldestKey) imageCache.delete(oldestKey);
    }
    imageCache.set(cacheKey, { buffer, contentType, timestamp: Date.now() });

    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('Access-Control-Allow-Origin', '*');
    return res.send(buffer);
  } catch (error: any) {
    console.error('Error in handleProxyImage:', error);
    return res.status(500).send(`Image proxy error: ${error?.message || 'Unknown error'}`);
  }
}
