const fs = require('fs');
const path = require('path');

const MIN_YEAR = parseInt(process.argv[2] || '2025', 10);
const MEDIA_EXTS = new Set([
  '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.webm', '.m4v', '.ts', '.mpg', '.mpeg'
]);

function isMedia(href) {
  const ext = path.extname(href.split('?')[0]).toLowerCase();
  return MEDIA_EXTS.has(ext);
}

function shouldSkipDir(pathname) {
  const clean = pathname.replace(/\/+$/, '');
  const lastSegment = decodeURIComponent(clean.split('/').pop() || '');
  // Skip year folders older than MIN_YEAR (e.g. "2024", "1998", "1900-1999")
  if (/^\d{4}$/.test(lastSegment)) {
    return parseInt(lastSegment, 10) < MIN_YEAR;
  }
  if (/^\d{4}-\d{4}$/.test(lastSegment)) {
    const endYear = parseInt(lastSegment.split('-')[1], 10);
    return endYear < MIN_YEAR;
  }
  return false;
}

async function fetchText(url, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timeout);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch {
      if (i === retries - 1) return null;
      await new Promise(r => setTimeout(r, 500 * (i + 1)));
    }
  }
  return null;
}

function extractLinks(html, baseUrl) {
  const dirs = [];
  const files = [];
  const hrefRegex = /href="([^"]+)"/gi;
  let match;
  while ((match = hrefRegex.exec(html)) !== null) {
    const rawHref = match[1];
    if (!rawHref || rawHref.startsWith('?') || rawHref.startsWith('#') || rawHref.startsWith('http://') || rawHref.startsWith('https://')) continue;
    if (rawHref === '../' || rawHref === '/' || rawHref.startsWith('/_h5ai/') || rawHref.startsWith('/icons/')) continue;

    let resolved;
    try {
      resolved = new URL(rawHref, baseUrl);
    } catch {
      continue;
    }
    if (resolved.origin !== new URL(baseUrl).origin) continue;

    const pathname = resolved.pathname;
    const basePathname = new URL(baseUrl).pathname;
    if (!pathname.startsWith(basePathname) || pathname === basePathname) continue;

    if (pathname.endsWith('/')) {
      if (!shouldSkipDir(pathname)) {
        dirs.push(resolved.href);
      }
    } else if (isMedia(pathname)) {
      try {
        files.push(decodeURIComponent(pathname).replace(/^\/+/, ''));
      } catch {
        files.push(pathname.replace(/^\/+/, ''));
      }
    }
  }
  return { dirs, files };
}

async function crawlAndMerge(rootUrl, outPath, concurrency = 25) {
  const existing = new Set();
  if (fs.existsSync(outPath)) {
    const lines = fs.readFileSync(outPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      if (line.trim()) existing.add(line.trim());
    }
  }
  const initialCount = existing.size;

  const queue = [rootUrl];
  const visited = new Set([rootUrl]);
  let active = 0;
  let processed = 0;

  return new Promise((resolve) => {
    function next() {
      while (active < concurrency && queue.length > 0) {
        const url = queue.shift();
        active++;
        (async () => {
          const html = await fetchText(url);
          if (html) {
            const { dirs, files } = extractLinks(html, url);
            for (const f of files) existing.add(f);
            for (const d of dirs) {
              if (!visited.has(d)) {
                visited.add(d);
                queue.push(d);
              }
            }
          }
          processed++;
        })().finally(() => {
          active--;
          if (queue.length === 0 && active === 0) {
            const sorted = Array.from(existing).sort();
            fs.writeFileSync(outPath, sorted.join('\n') + '\n', 'utf8');
            const added = sorted.length - initialCount;
            console.log(`DONE ${path.basename(outPath)}: ${sorted.length} total (+${added} new, ${processed} dirs crawled)`);
            resolve({ total: sorted.length, added, processed });
          } else {
            next();
          }
        });
      }
    }
    next();
  });
}

(async () => {
  const workspace = __dirname;
  console.log(`Crawling latest videos (MIN_YEAR=${MIN_YEAR})...`);
  await Promise.all([
    crawlAndMerge('https://movie.ctgfun.com/', path.join(workspace, 'ctgfun.txt'), 25),
    crawlAndMerge('https://fs.plus.net.bd/', path.join(workspace, 'plusnet.txt'), 25)
  ]);
})();
