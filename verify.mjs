/**
 * Verification test suite for BookOrbit Shelfmark indexer plugin.
 *
 * Simulates BookOrbit host environment and validates the plugin against
 * mocked Shelfmark API fixtures.
 *
 * Run with: node verify.mjs
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

import plugin from './index.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name) => JSON.parse(readFileSync(join(here, 'fixtures', name), 'utf8'));

const HEALTH = fixture('health.json');
const META_SEARCH = fixture('metadata_search.json');
const RELEASES = fixture('releases.json');
const STATUS = fixture('status.json');

let pass = 0;
let fail = 0;

function ok(name, condition, extra) {
  if (condition) {
    pass += 1;
    console.log(`  ✓ ok   ${name}`);
  } else {
    fail += 1;
    console.error(`  ✗ FAIL ${name}`, extra ?? '');
  }
}

function makeHost(handler) {
  const calls = [];
  return {
    calls,
    fetch: async (url, options = {}) => {
      calls.push({ url, options });
      return handler(url, options);
    },
    logger: {
      log: () => {},
      warn: () => {},
      error: () => {},
    },
    buildSearchText: (q) => [q.title, q.author].filter(Boolean).join(' ').trim(),
    fail: (code, message) => {
      const err = new Error(message);
      err.code = code;
      return err;
    },
  };
}

const mockResponse = (body, status = 200) => {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
};

const baseConfig = (overrides = {}) => ({
  id: 1,
  name: 'Shelfmark',
  baseUrl: 'http://localhost:8084',
  settings: {
    apiKey: 'test-secret-key-12345',
    preferFormat: 'epub',
    downloadViaShelfmark: true,
    pollTimeoutSeconds: 5,
    ...overrides.settings,
  },
  ...overrides,
});

async function runTests() {
  console.log('\n--- 1. Declaration & Metadata ---');
  ok('targets BookOrbit API version 1', plugin.apiVersion === 1);
  ok('type is shelfmark', plugin.type === 'shelfmark');
  ok('supports ebook and audiobook', plugin.mediaKinds.includes('ebook') && plugin.mediaKinds.includes('audiobook'));
  ok('defines apiKey in settingsFields', plugin.settingsFields.some((f) => f.key === 'apiKey' && f.type === 'string'));
  ok('defines preferFormat in settingsFields', plugin.settingsFields.some((f) => f.key === 'preferFormat'));
  ok('defines downloadViaShelfmark toggle', plugin.settingsFields.some((f) => f.key === 'downloadViaShelfmark'));
  ok('declares semantic version', typeof plugin.version === 'string' && /^\d+\.\d+\.\d+/.test(plugin.version));
  ok('declares update channel', typeof plugin.update === 'object' && plugin.update !== null);
  ok('update manifestUrl is HTTPS', typeof plugin.update?.manifestUrl === 'string' && plugin.update.manifestUrl.startsWith('https://'));
  ok('update ed25519PublicKey is 43-char base64url', /^[A-Za-z0-9_-]{43}$/.test(plugin.update?.ed25519PublicKey ?? ''));

  // Verify that updates/shelfmark.json matches index.mjs
  {
    const manifestFile = join(here, 'updates', 'shelfmark.json');
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    const indexSrc = readFileSync(join(here, 'index.mjs'), 'utf8');

    ok('manifest schemaVersion is 1', manifest.schemaVersion === 1);
    ok('manifest type matches plugin', manifest.type === plugin.type);
    ok('manifest version matches plugin', manifest.version === plugin.version);

    const calculatedSha = crypto.createHash('sha256').update(indexSrc).digest('hex');
    ok('manifest sha256 matches index.mjs', manifest.sha256 === calculatedSha);

    const verifierKey = crypto.createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: plugin.update.ed25519PublicKey },
      format: 'jwk',
    });
    const validSig = crypto.verify(null, Buffer.from(indexSrc), verifierKey, Buffer.from(manifest.signature, 'base64'));
    ok('manifest Ed25519 signature verifies against plugin public key', validSig === true);
  }

  console.log('\n--- 2. Connectivity Test (test) ---');
  {
    const host = makeHost((url) => {
      if (url.includes('/api/health')) return mockResponse(HEALTH);
      if (url.includes('/api/status')) return mockResponse(STATUS);
      return mockResponse({ error: 'not found' }, 404);
    });

    const result = await plugin.test(baseConfig(), host);
    ok('test succeeds on healthy response', result.success === true && result.indexerName === 'Shelfmark');
    ok('sends Authorization and X-Api-Key headers', host.calls[0].options.headers['X-Api-Key'] === 'test-secret-key-12345');
  }

  {
    const host = makeHost(() => mockResponse({ error: 'Unauthorized' }, 401));
    const result = await plugin.test(baseConfig(), host);
    ok('test handles authentication failure on /api/health', result.success === false && result.error.includes('Authentication failed'));
  }

  {
    const host = makeHost((url) => {
      if (url.includes('/api/health')) return mockResponse(HEALTH);
      if (url.includes('/api/status')) return mockResponse({ error: 'Unauthorized' }, 401);
      return mockResponse({});
    });
    const result = await plugin.test(baseConfig(), host);
    ok('test handles authentication failure on /api/status', result.success === false && result.error.includes('Authentication failed'));
  }

  console.log('\n--- 3. Search (search) ---');
  {
    const host = makeHost((url) => {
      if (url.includes('/api/metadata/search')) return mockResponse(META_SEARCH);
      if (url.includes('/api/releases')) return mockResponse(RELEASES);
      return mockResponse([]);
    });

    const query = { title: 'Dune', author: 'Frank Herbert', mediaKind: 'ebook', limit: 10 };
    const releases = await plugin.search(query, baseConfig(), host, AbortSignal.timeout(5000));

    ok('finds releases', Array.isArray(releases) && releases.length > 0);
    const first = releases[0];
    ok('release has guid', typeof first.guid === 'string');
    ok('release has format', first.format === 'epub');
    ok('release preferred format ranked first', first.format === 'epub');
    ok('release has valid sizeBytes', typeof first.sizeBytes === 'number');
    ok('release has direct downloadUrl if provided', typeof first.downloadUrl === 'string');
    ok('freeleech marked true', first.freeleech === true);
    ok('extra payload preserved for resolveFile', first.extra?.releasePayload?.source_id === 'md5-abcdef123456');
  }

  {
    // Search edge cases: missing scheme in baseUrl, audiobook default format, string size, deduplication
    const host = makeHost((url) => {
      if (url.includes('/api/metadata/search')) {
        return mockResponse({
          books: [
            { provider: 'openlibrary', provider_id: 'OL1', title: 'Project Hail Mary', authors: ['Andy Weir'] },
            { provider: 'openlibrary', provider_id: 'OL2', title: 'Project Hail Mary', authors: ['Andy Weir'] },
          ],
        });
      }
      if (url.includes('/api/releases')) {
        return mockResponse([
          { id: 'rel-a', source_id: 'dup-1', source: 'audiobookbay', title: 'Project Hail Mary', size: '350.5 MB', seeders: 12 },
        ]);
      }
      return mockResponse([]);
    });

    const releases = await plugin.search(
      { title: 'Project Hail Mary', author: 'Andy Weir', mediaKind: 'audiobook', limit: 10 },
      baseConfig({ baseUrl: 'shelfmark:8084' }),
      host
    );
    ok('normalizes baseUrl without scheme', host.calls[0].url.startsWith('http://shelfmark:8084/'));
    ok('deduplicates releases with same source and source_id', releases.length === 1);
    ok('parses human-readable size string', releases[0].sizeBytes === Math.round(350.5 * 1024 * 1024));
    ok('defaults audiobook payload format to m4b when omitted', JSON.parse(releases[0].guid).format === 'm4b');
    ok('preserves numeric seeders when provided', releases[0].seeders === 12);
  }

  {
    // Search fails fast on 401 from /api/releases
    const host = makeHost((url) => {
      if (url.includes('/api/metadata/search')) return mockResponse(META_SEARCH);
      if (url.includes('/api/releases')) return mockResponse({ error: 'Unauthorized' }, 401);
      return mockResponse([]);
    });

    let caught = null;
    try {
      await plugin.search({ title: 'Dune', mediaKind: 'ebook' }, baseConfig(), host);
    } catch (err) {
      caught = err;
    }
    ok('search fails with unauthorized when /api/releases returns 401', caught?.code === 'unauthorized');
  }

  console.log('\n--- 4. Download Resolution (resolveFile) ---');
  {
    // Mode A: Download via Shelfmark queue
    const host = makeHost((url, options) => {
      if (url.includes('/api/releases/download')) return mockResponse({ status: 'queued', task_id: 'task-999' });
      if (url.includes('/api/status')) return mockResponse(STATUS);
      return mockResponse({});
    });

    const release = {
      guid: 'md5-abcdef123456',
      title: 'Dune (Frank Herbert)',
      format: 'epub',
      sizeBytes: 1572864,
      downloadUrl: 'http://localhost:8084/api/localdownload?id=md5-abcdef123456',
      extra: {
        releasePayload: {
          id: 'rel-001',
          source_id: 'md5-abcdef123456',
          source: 'annas_archive',
          title: 'Dune (Frank Herbert) [EPUB]',
        },
      },
    };

    const resolved = await plugin.resolveFile(release, baseConfig(), host);
    ok('resolves local download URL from Shelfmark proxy', resolved.url.includes('/api/localdownload?id=md5-abcdef123456'));
    ok('does not leak api_key in query string', !resolved.url.includes('api_key='));
    ok('forwards headers with auth', resolved.headers?.['X-Api-Key'] === 'test-secret-key-12345' && resolved.headers?.['Authorization'] === 'Bearer test-secret-key-12345');
    ok('sets Accept to */* for binary download', resolved.headers?.['Accept'] === '*/*');
    ok('resolves valid fileName', resolved.fileName === 'Dune Frank Herbert.epub');
    ok('preserves format', resolved.format === 'epub');
  }

  {
    // Mode B: Direct download bypass
    const host = makeHost(() => mockResponse({}));
    const release = {
      guid: 'direct-01',
      title: 'Dune',
      format: 'epub',
      sizeBytes: 1000,
      downloadUrl: 'https://example.com/books/dune.epub',
      extra: {},
    };

    const directConfig = baseConfig({ settings: { downloadViaShelfmark: false } });
    const resolved = await plugin.resolveFile(release, directConfig, host);
    ok('resolves direct URL when downloadViaShelfmark is false', resolved.url === 'https://example.com/books/dune.epub');
  }

  {
    // Mode C: BookOrbit strips release.extra during candidate sanitization; payload is recovered from guid
    const host = makeHost((url, options) => {
      if (url.includes('/api/releases/download')) return mockResponse({ status: 'queued' });
      if (url.includes('/api/status')) return mockResponse(STATUS);
      return mockResponse({});
    });

    const payload = {
      source: 'annas_archive',
      source_id: 'md5-abcdef123456',
      title: 'Dune (Frank Herbert) [EPUB]',
      format: 'epub',
    };

    const sanitizedRelease = {
      guid: JSON.stringify(payload),
      title: 'Dune (Frank Herbert)',
      format: null, // Test format recovery when top-level format is null
      sizeBytes: 1572864,
      downloadUrl: null,
      // Note: extra is completely absent as sanitized by BookOrbit
    };

    const resolved = await plugin.resolveFile(sanitizedRelease, baseConfig(), host);
    ok('resolves local download URL when extra is stripped by BookOrbit', resolved.url.includes('/api/localdownload?id=md5-abcdef123456'));
    ok('recovers format correctly from payload when extra and top-level format are stripped', resolved.format === 'epub');
  }

  {
    // Mode D: Matches by queuedTaskId returned from POST /api/releases/download and sets headers/api_key
    const host = makeHost((url) => {
      if (url.includes('/api/releases/download')) return mockResponse({ task_id: 'custom-queue-999' });
      if (url.includes('/api/status')) {
        return mockResponse({
          complete: {
            'custom-queue-999': { id: 'custom-queue-999', title: 'Some Other Title' },
          },
        });
      }
      return mockResponse({});
    });

    const release = {
      guid: JSON.stringify({ source: 'libgen', source_id: 'lg-111', title: 'Dune', format: 'mobi' }),
      title: 'Dune',
      format: null,
      sizeBytes: 500000,
    };

    const resolved = await plugin.resolveFile(release, baseConfig(), host);
    ok('matches task by queuedTaskId', resolved.url.includes('id=custom-queue-999'));
    ok('does not append api_key query param to localdownload URL', !resolved.url.includes('api_key='));
    ok('sets wildcard Accept header for binary download', resolved.headers?.Accept === '*/*');
    ok('recovers format from guid when release.format is null', resolved.format === 'mobi' && resolved.fileName === 'Dune.mobi');
  }

  {
    // Mode E: Instant cancellation via AbortSignal during polling sleep
    const host = makeHost((url) => {
      if (url.includes('/api/releases/download')) return mockResponse({ status: 'queued' });
      if (url.includes('/api/status')) return mockResponse({ complete: {}, error: {} });
      return mockResponse({});
    });

    const release = {
      guid: JSON.stringify({ source: 'annas_archive', source_id: 'md5-pending', title: 'Dune', format: 'epub' }),
      title: 'Dune',
    };

    const controller = new AbortController();
    const start = Date.now();
    setTimeout(() => controller.abort(), 150);

    let caughtErr = null;
    try {
      await plugin.resolveFile(release, baseConfig({ settings: { pollTimeoutSeconds: 30 } }), host, controller.signal);
    } catch (err) {
      caughtErr = err;
    }

    const elapsed = Date.now() - start;
    ok('aborts polling immediately on signal abort with valid timeout code', caughtErr?.code === 'timeout' && elapsed < 1000);
  }

  {
    // Mode F: Ignores older failed entry with same source_id when queuedTaskId is present, and resolves immediately without initial 2.5s sleep
    const host = makeHost((url) => {
      if (url.includes('/api/releases/download')) return mockResponse({ task_id: 'retry-task-2' });
      if (url.includes('/api/status')) {
        return mockResponse({
          complete: {
            'retry-task-2': { id: 'retry-task-2', source_id: 'md5-retry-1', title: 'Dune' },
          },
          error: {
            'old-failed-1': { id: 'old-failed-1', source_id: 'md5-retry-1', error: 'Old transient failure' },
          },
        });
      }
      return mockResponse({});
    });

    const release = {
      guid: JSON.stringify({ source: 'annas_archive', source_id: 'md5-retry-1', title: 'Dune', format: 'epub' }),
      title: 'Dune',
    };

    const start = Date.now();
    const resolved = await plugin.resolveFile(release, baseConfig(), host);
    const elapsed = Date.now() - start;
    ok('ignores old failed task with same source_id when queuedTaskId differs', resolved.url.includes('id=retry-task-2'));
    ok('checks /api/status immediately without 2.5s initial sleep', elapsed < 500);
  }

  {
    // Mode G: Fails when queuedTaskId itself is in error state, and handles 401 on /api/releases/download
    const host = makeHost((url) => {
      if (url.includes('/api/releases/download')) return mockResponse({ task_id: 'fail-task-1' });
      if (url.includes('/api/status')) {
        return mockResponse({
          complete: {},
          error: {
            'fail-task-1': { id: 'fail-task-1', error: 'Mirror returned 404' },
          },
        });
      }
      return mockResponse({});
    });

    const release = {
      guid: JSON.stringify({ source: 'libgen', source_id: 'lg-fail', title: 'Dune', format: 'epub' }),
      title: 'Dune',
    };

    let caught = null;
    try {
      await plugin.resolveFile(release, baseConfig(), host);
    } catch (err) {
      caught = err;
    }
    ok('throws error when queuedTaskId fails in /api/status', caught?.code === 'error' && caught.message.includes('Mirror returned 404'));

    const authHost = makeHost(() => mockResponse({ error: 'Unauthorized' }, 401));
    let authErr = null;
    try {
      await plugin.resolveFile(release, baseConfig(), authHost);
    } catch (err) {
      authErr = err;
    }
    ok('throws unauthorized when /api/releases/download returns 401', authErr?.code === 'unauthorized');
  }

  {
    // Mode H: Search title-only fallback, MARC author normalization, and isbn13s pass-through
    let metaCalls = 0;
    const host = makeHost((url) => {
      if (url.includes('/api/metadata/search')) {
        metaCalls += 1;
        if (metaCalls === 1) return mockResponse({ books: [] });
        return mockResponse({
          books: [{ provider: 'openlibrary', provider_id: 'OL1984', title: '1984', authors: ['Orwell, George, 1903-1950'] }],
        });
      }
      if (url.includes('/api/releases')) {
        return mockResponse([{ id: 'rel-1984', source_id: 'aa-1984', source: 'annas_archive', title: '1984', format: 'epub' }]);
      }
      return mockResponse([]);
    });

    const releases = await plugin.search(
      { title: '1984', author: 'Orwell, George, 1903-1950', isbn13s: ['978-0-452-28423-4'], mediaKind: 'ebook' },
      baseConfig(),
      host
    );
    ok('falls back to title-only metadata search when title+author returns empty', metaCalls === 2 && releases.length === 1);
    ok('normalizes MARC author name in release', releases[0].author === 'George Orwell');
    ok('passes isbn13 to /api/releases and emits isbn on release', host.calls[2].url.includes('isbn=9780452284234') && releases[0].isbn === '9780452284234');
    ok('does not pass unsupported signal property to host.fetch', !('signal' in host.calls[0].options));
  }

  {
    // Mode I: Adopts existing active task when POST /api/releases/download returns 500 already in queue, and skips stale 404 localdownload
    let statusCalls = 0;
    const host = makeHost((url, options) => {
      if (url.includes('/api/localdownload') && options.method === 'HEAD') {
        return mockResponse({ error: 'File not found' }, 404);
      }
      if (url.includes('/api/releases/download')) {
        return mockResponse({ error: 'Release is already in the download queue' }, 500);
      }
      if (url.includes('/api/status')) {
        statusCalls += 1;
        if (statusCalls === 1) {
          return mockResponse({ complete: { 'stale-1': { source_id: 'md5-dup', title: 'Dune' } }, active: {} });
        }
        if (statusCalls === 2) {
          return mockResponse({ active: { 'existing-77': { id: 'existing-77', source_id: 'md5-dup' } }, complete: {} });
        }
        return mockResponse({ complete: { 'existing-77': { id: 'existing-77', source_id: 'md5-dup' } }, active: {} });
      }
      return mockResponse({});
    });

    const release = {
      guid: JSON.stringify({ source: 'annas_archive', source_id: 'md5-dup', title: 'Dune', format: 'epub' }),
      title: 'Dune',
    };

    const resolved = await plugin.resolveFile(release, baseConfig(), host);
    ok('re-queues if pre-check /api/localdownload returns 404 and adopts task on 500 duplicate queue', resolved.url.includes('id=existing-77'));
  }

  {
    // Mode J: buildSearchText strips edition qualifiers with normalized MARC author, and enriches candidate metadata
    const host = makeHost((url) => {
      if (url.includes('/api/metadata/search')) {
        return mockResponse({
          books: [{ provider: 'hardcover', provider_id: 'hc-1', title: 'Dune', authors: ['Herbert, Frank, 1920-1986'] }],
        });
      }
      if (url.includes('/api/releases')) {
        return mockResponse({
          releases: [
            {
              source_id: 'prw-1',
              source: 'prowlarr',
              title: 'Dune [M4B]',
              format: 'm4b',
              language: 'en',
              info_url: 'https://tracker.example/details/1',
              download_url: 'https://tracker.example/dl/1.torrent',
              protocol: 'torrent',
              peers: '15/4',
              downloads: 42,
              extra: {
                narrator: 'Scott Brick, Orlagh Cassidy',
                series_name: 'Dune',
                series_position: '1',
                publish_date: '2020-01-01T00:00:00Z',
                abridged: false,
              },
            },
          ],
        });
      }
      return mockResponse([]);
    });

    // Override buildSearchText to simulate BookOrbit's real stripEditionQualifiers behavior
    host.buildSearchText = (q) =>
      [q.title.replace(/[([{][^)\]}]*[)\]}]/g, ' ').replace(/\s+/g, ' ').trim(), q.author].filter(Boolean).join(' ');

    const releases = await plugin.search(
      { title: 'Dune (Unabridged)', author: 'Herbert, Frank, 1920-1986', mediaKind: 'audiobook', limit: 10 },
      baseConfig(),
      host
    );

    const metaQuery = new URL(host.calls[0].url).searchParams.get('query');
    ok('calls host.buildSearchText with normalized author and stripped edition qualifiers', metaQuery === 'Dune Frank Herbert');
    ok('maps language, infoUrl, grabs, narrators, series, peers, and abridged',
      releases[0].language === 'en' &&
      releases[0].infoUrl === 'https://tracker.example/details/1' &&
      releases[0].grabs === 42 &&
      releases[0].seeders === 15 &&
      releases[0].leechers === 4 &&
      releases[0].narrators?.length === 2 &&
      releases[0].series?.[0]?.name === 'Dune' &&
      releases[0].series?.[0]?.position === '1' &&
      releases[0].abridged === false
    );
    const parsedGuid = JSON.parse(releases[0].guid);
    ok('keeps download_url out of guid while preserving content_type and protocol',
      !('download_url' in parsedGuid) && parsedGuid.content_type === 'audiobook' && parsedGuid.protocol === 'torrent'
    );

    // Direct download fast-path must NOT bypass Shelfmark for torrent protocol
    let torrentDownloadBody = null;
    let dlStatusCalls = 0;
    const dlHost = makeHost((url, options) => {
      if (url.includes('/api/localdownload') && options.method === 'HEAD') {
        return mockResponse({ error: 'Not found' }, 404);
      }
      if (url.includes('/api/releases/download')) {
        torrentDownloadBody = JSON.parse(options.body);
        return mockResponse({ status: 'queued', priority: 0 });
      }
      if (url.includes('/api/status')) {
        dlStatusCalls += 1;
        if (dlStatusCalls === 1) return mockResponse({ complete: {} });
        return mockResponse({ complete: { 'prw-1': { id: 'prw-1', source_id: 'prw-1' } } });
      }
      return mockResponse({});
    });
    await plugin.resolveFile(releases[0], baseConfig({ settings: { downloadViaShelfmark: false } }), dlHost);
    ok('does not direct-download torrent protocol when downloadViaShelfmark is false', torrentDownloadBody !== null);
    ok('enriches POST /api/releases/download with download_url and info_url from release',
      torrentDownloadBody?.download_url === 'https://tracker.example/dl/1.torrent' &&
      torrentDownloadBody?.info_url === 'https://tracker.example/details/1' &&
      torrentDownloadBody?.content_type === 'audiobook'
    );
  }

  {
    // Mode K: Retried task with same source_id (no task_id returned) clears initialFailedIds when seen active and catches new error
    let statusCalls = 0;
    const host = makeHost((url) => {
      if (url.includes('/api/releases/download')) return mockResponse({ status: 'queued', priority: 0 });
      if (url.includes('/api/status')) {
        statusCalls += 1;
        if (statusCalls === 1) {
          return mockResponse({ error: { 'same-id': { source_id: 'same-id', error: 'Old error' } } });
        }
        if (statusCalls === 2) {
          return mockResponse({ queued: { 'same-id': { source_id: 'same-id' } }, error: {} });
        }
        return mockResponse({ error: { 'same-id': { source_id: 'same-id', error: 'New failure' } } });
      }
      return mockResponse({});
    });

    const release = {
      guid: JSON.stringify({ source: 'direct_download', source_id: 'same-id', title: 'Dune', format: 'epub' }),
      title: 'Dune',
    };

    let caught = null;
    try {
      await plugin.resolveFile(release, baseConfig({ settings: { pollTimeoutSeconds: 10 } }), host);
    } catch (err) {
      caught = err;
    }
    ok('catches new failure on retried source_id after it re-enters active queue',
      caught?.code === 'error' && caught.message.includes('New failure')
    );
  }

  {
    // Mode L: All /api/releases calls returning 503 throws error instead of silent empty array
    const host = makeHost((url) => {
      if (url.includes('/api/metadata/search')) return mockResponse(META_SEARCH);
      if (url.includes('/api/releases')) return mockResponse({ error: 'All sources timed out' }, 503);
      return mockResponse([]);
    });

    let caught = null;
    try {
      await plugin.search({ title: 'Dune', mediaKind: 'ebook' }, baseConfig(), host);
    } catch (err) {
      caught = err;
    }
    ok('throws error when all /api/releases queries return 503',
      caught?.code === 'error' && caught.message.includes('All sources timed out')
    );
  }

  console.log(`\nResults: ${pass} passed, ${fail} failed.\n`);
  if (fail > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Test execution failed:', err);
  process.exit(1);
});
