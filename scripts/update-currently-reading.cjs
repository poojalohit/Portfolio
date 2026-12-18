/**
 * Fetch the currently reading book from Goodreads and update portfolio data.
 *
 * Goodreads retired shelf RSS feeds (list_rss now returns 404). This script
 * first tries RSS, then falls back to the public custom-widget endpoint.
 */

const https = require('https');
const fs = require('fs');
const path = require('path');

const GOODREADS_USER_ID = '118553692';
const RSS_URL = `https://www.goodreads.com/review/list_rss/${GOODREADS_USER_ID}?shelf=currently-reading`;
const WIDGET_URL = `https://www.goodreads.com/review/custom_widget/${GOODREADS_USER_ID}?shelf=currently-reading&num_books=1&widget_id=portfolio-${Date.now()}`;

function fetchUrl(url, accept) {
  return new Promise((resolve, reject) => {
    const options = {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; PortfolioBot/1.0)',
        Accept: accept || '*/*',
      },
    };
    https.get(url, options, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`HTTP ${res.statusCode}: ${res.statusMessage}`));
        return;
      }
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => resolve(data));
      res.on('error', reject);
    }).on('error', reject);
  });
}

function decodeHtml(value) {
  return String(value || '')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCharCode(parseInt(n, 16)));
}

function upgradeCoverUrl(coverUrl) {
  if (coverUrl && coverUrl.includes('gr-assets.com')) {
    return coverUrl.replace(/\._S[XY]\d+_\./, '.');
  }
  return coverUrl;
}

function parseBookFromRSS(xml) {
  const itemMatch = xml.match(/<item>([\s\S]*?)<\/item>/);
  if (!itemMatch) {
    return null;
  }

  const item = itemMatch[1];

  let title = null;
  const titleCDataMatch = item.match(/<title><!\[CDATA\[(.*?)\]\]><\/title>/);
  const titlePlainMatch = item.match(/<title>([^<]+)<\/title>/);
  if (titleCDataMatch) {
    title = titleCDataMatch[1].trim();
  } else if (titlePlainMatch) {
    title = titlePlainMatch[1].trim();
  }

  if (title) {
    title = title.replace(/\s*\([^)]*#\d+[^)]*\)\s*$/, '').trim();
  }

  const authorMatch = item.match(/<author_name>([^<]+)<\/author_name>/);
  const author = authorMatch ? authorMatch[1].trim() : null;

  let coverUrl = null;
  const largeImageMatch = item.match(/<book_large_image_url><!\[CDATA\[(.*?)\]\]><\/book_large_image_url>/);
  if (largeImageMatch && largeImageMatch[1]) {
    coverUrl = largeImageMatch[1].trim();
  }

  if (!coverUrl) {
    const imageMatch = item.match(/<book_image_url><!\[CDATA\[(.*?)\]\]><\/book_image_url>/);
    if (imageMatch && imageMatch[1]) {
      coverUrl = imageMatch[1].trim();
    }
  }

  if (!coverUrl) {
    const descMatch = item.match(/<description>[\s\S]*?<!\[CDATA\[([\s\S]*?)\]\]>[\s\S]*?<\/description>/);
    if (descMatch) {
      const imgMatch = descMatch[1].match(/src="([^"]+)"/);
      if (imgMatch) {
        coverUrl = imgMatch[1];
      }
    }
  }

  coverUrl = upgradeCoverUrl(coverUrl);

  const isbnMatch = item.match(/<isbn>([^<]+)<\/isbn>/);
  const isbn = isbnMatch ? isbnMatch[1].trim() : null;

  const bookIdMatch = item.match(/<book_id>([^<]+)<\/book_id>/);
  const bookId = bookIdMatch ? bookIdMatch[1].trim() : null;

  if (!title || !author) {
    return null;
  }

  return {
    title,
    author,
    coverUrl,
    isbn,
    bookId,
    goodreadsUrl: bookId ? `https://www.goodreads.com/book/show/${bookId}` : null,
  };
}

function extractWidgetHtml(js) {
  const marker = "var widget_code = '";
  const start = js.indexOf(marker);
  if (start === -1) {
    return null;
  }

  let i = start + marker.length;
  let raw = '';
  while (i < js.length) {
    const ch = js[i];
    if (ch === '\\' && i + 1 < js.length) {
      raw += ch + js[i + 1];
      i += 2;
      continue;
    }
    if (ch === "'") {
      break;
    }
    raw += ch;
    i += 1;
  }

  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\\//g, '/')
    .replace(/\\'/g, "'")
    .replace(/\\"/g, '"');
}

function parseBookFromWidget(js) {
  const html = extractWidgetHtml(js);
  if (!html) {
    return null;
  }

  const titleMatch =
    html.match(/gr_custom_title_[\w-]+">\s*<a[^>]*>([^<]+)<\/a>/) ||
    html.match(/title="([^"]+)"/);
  const authorMatch = html.match(/gr_custom_author_[\w-]+">\s*by\s*<a[^>]*>([^<]+)<\/a>/);
  const coverMatch = html.match(/src="(https:\/\/i\.gr-assets\.com\/[^"]+)"/);

  const title = titleMatch ? decodeHtml(titleMatch[1]).trim() : null;
  const author = authorMatch ? decodeHtml(authorMatch[1]).trim() : null;
  const coverUrl = coverMatch ? upgradeCoverUrl(coverMatch[1].trim()) : null;

  let bookId = null;
  if (coverUrl) {
    const idMatch = coverUrl.match(/\/books\/\d+l\/(\d+)/);
    if (idMatch) bookId = idMatch[1];
  }

  if (!title || !author) {
    return null;
  }

  return {
    title,
    author,
    coverUrl,
    isbn: null,
    bookId,
    goodreadsUrl: bookId ? `https://www.goodreads.com/book/show/${bookId}` : null,
  };
}

function updatePortfolioData(book) {
  const dataFilePath = path.join(__dirname, '..', 'src', 'data', 'portfolioData.tsx');
  let content = fs.readFileSync(dataFilePath, 'utf8');

  const coverLine = book.coverUrl ? `\n  coverUrl: '${book.coverUrl}',` : '';
  const goodreadsLine = book.goodreadsUrl ? `\n  goodreadsUrl: '${book.goodreadsUrl}',` : '';

  const newCurrentlyReading = `export const currentlyReading = {
  title: '${book.title.replace(/'/g, "\\'")}',
  author: '${book.author.replace(/'/g, "\\'")}',${coverLine}${goodreadsLine}
}`;

  const regex = /export const currentlyReading = \{[\s\S]*?\n\}/;

  if (regex.test(content)) {
    content = content.replace(regex, newCurrentlyReading);
    fs.writeFileSync(dataFilePath, content, 'utf8');
    console.log(`✓ Updated currently reading to: "${book.title}" by ${book.author}`);
    return true;
  }

  console.error('Could not find currentlyReading export in portfolioData.tsx');
  return false;
}

async function fetchCurrentlyReading() {
  try {
    console.log('Fetching Goodreads RSS feed...');
    const xml = await fetchUrl(RSS_URL, 'application/rss+xml, application/xml, text/xml, */*');
    const book = parseBookFromRSS(xml);
    if (book) {
      return book;
    }
    console.log('RSS feed returned no currently reading book.');
  } catch (error) {
    console.log(`RSS unavailable (${error.message}). Falling back to Goodreads widget.`);
  }

  console.log('Fetching Goodreads currently-reading widget...');
  const widget = await fetchUrl(WIDGET_URL, 'text/javascript, application/javascript, */*');
  return parseBookFromWidget(widget);
}

async function main() {
  try {
    const book = await fetchCurrentlyReading();

    if (!book) {
      console.log('No book currently being read, or could not parse Goodreads data.');
      process.exit(0);
    }

    console.log(`Found: "${book.title}" by ${book.author}`);
    if (book.coverUrl) {
      console.log(`Cover URL: ${book.coverUrl}`);
    }

    const updated = updatePortfolioData(book);

    if (updated) {
      console.log('Portfolio data updated successfully!');
    }
  } catch (error) {
    console.error('Error:', error.message);
    console.error('Stack:', error.stack);
    // Don't fail the weekly workflow; running updates should still proceed.
    process.exit(0);
  }
}

main();
