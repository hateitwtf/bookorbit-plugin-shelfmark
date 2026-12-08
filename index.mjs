/**
 * Shelfmark indexer plugin for BookOrbit.
 *
 * Connects BookOrbit book requests to a self-hosted Shelfmark instance
 * (https://github.com/calibrain/shelfmark) via its REST API.
 *
 * Supports searching book metadata, finding releases across configured sources
 * (Anna's Archive, Libgen, etc.), and routing downloads through Shelfmark's
 * bypass / download pipeline.
 *
 * Single-file and dependency-free following BookOrbit's indexer plugin specification.
 */

const USER_AGENT = 'BookOrbit-Shelfmark-Plugin/1.0.5';

/** Fallback maximum number of releases to return per search. */
const MAX_RESULTS = 25;

/** Default format preferences. */
const FORMAT_PREFERENCE = ['epub', 'mobi', 'azw3', 'pdf', 'm4b', 'mp3'];

export default {
  apiVersion: 1,
  version: '1.0.5',
  update: {
    manifestUrl: 'https://raw.githubusercontent.com/hateitwtf/bookorbit-plugin-shelfmark/main/updates/shelfmark.json',
    ed25519PublicKey: 'CZDs4fE6KQAYxn_xkPUAfITp-n0vVECZ-WjVCu7h-e4',
  },
  type: 'shelfmark',
  label: 'Shelfmark',
  mediaKinds: ['ebook', 'audiobook'],
  requiresCredential: false,
  credentialKind: null,
  usesCategories: false,
  seedsBack: false,

  defaultBaseUrl: 'http://localhost:8084',
  baseUrlHint: 'Base address of your Shelfmark server (e.g. http://localhost:8084 or http://shelfmark:8084).',

  settingsFields: [
    {
      key: 'apiKey',
      type: 'string',
      label: 'Shelfmark API Key',
      hint: 'The SHELFMARK_API_KEY value configured in your Shelfmark environment (optional if auth is disabled).',
      default: '',
    },
    {
      key: 'preferFormat',
      type: 'string',
      label: 'Preferred Format',
      hint: 'File format given priority in search ranking: epub, mobi, azw3, pdf, or any.',
      default: 'epub',
    },
    {
      key: 'releaseSource',
      type: 'string',
      label: 'Release Source',
      hint: 'Release source to query: all, libgen, direct_download, prowlarr, or audiobookbay.',
      default: 'all',
    },
    {
      key: 'downloadViaShelfmark',
      type: 'boolean',
      label: 'Download via Shelfmark',
      hint: 'Trigger download inside Shelfmark and serve file via local proxy. Recommended if bypass/VPN/Tor is required.',
      default: true,
    },
    {
      key: 'pollTimeoutSeconds',
      type: 'number',
      label: 'Download Wait Timeout (seconds)',
      hint: 'Maximum time to wait for Shelfmark to finish downloading a release before timing out.',
      default: 180,
    },
  ],

  /**
   * Health and connectivity test invoked by the BookOrbit web UI.
   *
   * @param {object} config - BookOrbit indexer configuration.
   * @param {object} host - BookOrbit host helper (host.fetch, host.fail, host.logger).
   * @returns {Promise<{success: boolean, indexerName?: string, error?: string}>}
   */
  async test(config, host) {
    try {
      const baseUrl = cleanUrl(config.baseUrl);
      const headers = makeHeaders(config);

      // Verify basic connectivity and health endpoint
      const response = await safeHostFetch(host, `${baseUrl}/api/health`, { headers });

      if (response.status === 401 || response.status === 403) {
        return {
          success: false,
          error: 'Authentication failed. Check your Shelfmark API key.',
        };
      }

      if (!response.ok) {
        return {
          success: false,
          error: `Shelfmark answered with HTTP ${response.status}`,
        };
      }

      // Check if config or status endpoint is accessible
      const statusRes = await safeHostFetch(host, `${baseUrl}/api/status`, { headers });

      if (statusRes.status === 401 || statusRes.status === 403) {
        return {
          success: false,
          error: 'Authentication failed. Check your Shelfmark API key.',
        };
      }

      if (!statusRes.ok) {
        return {
          success: false,
          error: `Connected to health endpoint, but status query returned HTTP ${statusRes.status}. Check permissions.`,
        };
      }

      return {
        success: true,
        indexerName: 'Shelfmark',
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  },

  /**
   * Search Shelfmark for book releases matching a query.
   *
   * @param {object} query - Search query object from BookOrbit (title, author, mediaKind, limit, etc.).
   * @param {object} config - Indexer configuration (baseUrl, settings).
   * @param {object} host - BookOrbit host helper.
   * @param {AbortSignal} [signal] - Cancellation signal.
   * @returns {Promise<Array<object>>} - List of BookOrbit release objects.
   */
  async search(query, config, host, signal) {
    const baseUrl = cleanUrl(config.baseUrl);
    const headers = makeHeaders(config);
    const contentType = query.mediaKind === 'audiobook' ? 'audiobook' : 'ebook';
    const isbn = extractIsbn(query);
    const cleanTitle = String(query.title || '').trim();
    const cleanAuthor = normalizeAuthor(query.author);

    // Build the query string using host helper (with normalized author) or fallback
    const searchText = typeof host.buildSearchText === 'function'
      ? host.buildSearchText({ ...query, title: cleanTitle, author: cleanAuthor || null })
      : [cleanTitle, cleanAuthor].filter(Boolean).join(' ').trim();

    if (!searchText && !isbn) {
      return [];
    }

    // Step 1: Query Shelfmark metadata search (with title-only fallback if author query returns empty)
    const fetchMetadata = async (q) => {
      const metadataUrl = new URL(`${baseUrl}/api/metadata/search`);
      metadataUrl.searchParams.set('query', q);
      metadataUrl.searchParams.set('content_type', contentType);
      metadataUrl.searchParams.set('limit', '5');

      let metaRes;
      try {
        metaRes = await safeHostFetch(host, metadataUrl.href, { headers }, signal);
      } catch (err) {
        if (signal?.aborted) return null;
        throw host.fail('unreachable', `Failed to connect to Shelfmark: ${err.message}`);
      }

      if (!metaRes.ok) {
        if (metaRes.status === 401 || metaRes.status === 403) {
          throw host.fail('unauthorized', 'Shelfmark rejected authentication. Verify API key.');
        }
        throw host.fail('error', `Shelfmark search returned HTTP ${metaRes.status}`);
      }

      const metaData = await metaRes.json().catch(() => ({ books: [] }));
      return Array.isArray(metaData.books) ? metaData.books : [];
    };

    let books = await fetchMetadata(searchText || isbn);
    if (books === null) return [];
    if (books.length === 0 && cleanAuthor && cleanTitle) {
      books = await fetchMetadata(cleanTitle);
      if (books === null) return [];
    }

    if (books.length === 0) {
      return [];
    }

    const preferredFormat = (config.settings?.preferFormat || 'epub').toLowerCase();
    const defaultFormat = contentType === 'audiobook' ? 'm4b' : 'epub';
    const source = (config.settings?.releaseSource || 'all').toLowerCase();
    const releases = [];
    const seenKeys = new Set();
    const maxResults = query.limit || MAX_RESULTS;

    // Step 2: Search available download releases across top book metadata matches in parallel
    const targetBooks = books.filter((b) => b?.provider && b?.provider_id).slice(0, 2);
    if (targetBooks.length === 0) {
      return [];
    }

    const releaseResults = await Promise.allSettled(
      targetBooks.map(async (book) => {
        const releasesUrl = new URL(`${baseUrl}/api/releases`);
        releasesUrl.searchParams.set('provider', book.provider);
        releasesUrl.searchParams.set('book_id', book.provider_id);
        releasesUrl.searchParams.set('title', book.title || cleanTitle || '');
        releasesUrl.searchParams.set('author', normalizeAuthor(Array.isArray(book.authors) ? book.authors[0] : null) || cleanAuthor || '');
        releasesUrl.searchParams.set('content_type', contentType);
        const bookIsbn = extractIsbn(book) || isbn;
        if (bookIsbn) {
          releasesUrl.searchParams.set('isbn', bookIsbn);
        }
        if (source && source !== 'all') {
          releasesUrl.searchParams.set('source', source);
        }

        const relRes = await safeHostFetch(host, releasesUrl.href, { headers }, signal);
        if (relRes.status === 401 || relRes.status === 403) {
          throw host.fail('unauthorized', 'Shelfmark rejected authentication. Verify API key.');
        }
        if (!relRes.ok) {
          const errData = await relRes.json().catch(() => null);
          const errMsg = errData?.error || `HTTP ${relRes.status}`;
          host.logger?.warn?.(`Shelfmark /api/releases failed for ${book.provider}:${book.provider_id}: ${errMsg}`);
          return { book, foundReleases: [], failedStatus: relRes.status, errorMessage: errMsg };
        }

        const relData = await relRes.json().catch(() => ({ releases: [] }));
        const foundReleases = Array.isArray(relData)
          ? relData
          : Array.isArray(relData.releases)
            ? relData.releases
            : [];

        return { book, foundReleases, failedStatus: null, errorMessage: null };
      })
    );

    let failedBooks = 0;
    let lastError = null;

    for (const outcome of releaseResults) {
      if (outcome.status === 'rejected') {
        if (outcome.reason?.code === 'unauthorized') {
          throw outcome.reason;
        }
        failedBooks += 1;
        lastError = outcome.reason?.message || String(outcome.reason);
        continue;
      }

      const { book, foundReleases, failedStatus, errorMessage } = outcome.value;
      if (failedStatus && failedStatus >= 500) {
        failedBooks += 1;
        lastError = errorMessage;
      }

      for (const rel of foundReleases) {
        const rawSourceId = rel.source_id ?? rel.id;
        const directUrl = rel.download_url || rel.downloadUrl || rel.url || null;
        if ((!rel.source || rawSourceId === undefined || rawSourceId === null || rawSourceId === '') && !directUrl) {
          continue;
        }

        const dedupeKey = rawSourceId !== undefined && rawSourceId !== null && rawSourceId !== ''
          ? `${rel.source || ''}:${rawSourceId}`
          : null;
        if (dedupeKey) {
          if (seenKeys.has(dedupeKey)) continue;
          seenKeys.add(dedupeKey);
        }

        const rawFormat = (rel.format || rel.extension || '').toLowerCase().replace(/^\./, '');
        const sizeBytes = parseSizeBytes(rel.size_bytes ?? rel.sizeBytes ?? rel.size);
        const releaseIsbn = extractIsbn(rel) || extractIsbn(book) || isbn || null;
        const relAuthor = normalizeAuthor(rel.extra?.author) ||
          (Array.isArray(book.authors) && book.authors.map(normalizeAuthor).filter(Boolean).join(', ')) ||
          cleanAuthor ||
          null;
        const { seeders, leechers } = parsePeers(rel);
        const narrators = parseNarrators(rel.extra?.narrator);
        const series = parseSeries(rel.extra?.series_name, rel.extra?.series_position);
        const grabs = toNumber(rel.downloads ?? rel.extra?.downloads);
        const publishedAt = typeof rel.extra?.publish_date === 'string' && rel.extra.publish_date.trim()
          ? rel.extra.publish_date.trim()
          : null;

        // Keep guid compact (BookOrbit slices guid at 4000 chars); large URLs travel in downloadUrl/infoUrl.
        const payload = {
          source: rel.source,
          source_id: rawSourceId,
          title: rel.title || book.title || cleanTitle,
          format: rawFormat || defaultFormat,
          content_type: contentType,
          ...(rel.protocol ? { protocol: rel.protocol } : {}),
          ...(relAuthor ? { author: relAuthor.slice(0, 120) } : {}),
          ...(typeof rel.size === 'string' && rel.size.trim() ? { size: rel.size.trim().slice(0, 40) } : {}),
        };

        // Standard BookOrbit release record.
        // We pack the payload into guid so BookOrbit's candidate sanitizer preserves it.
        releases.push({
          guid: JSON.stringify(payload),
          title: rel.title || book.title || cleanTitle,
          bookTitle: book.title || cleanTitle,
          author: relAuthor,
          isbn: releaseIsbn,
          format: rawFormat || null,
          ...(rel.language ? { language: String(rel.language) } : {}),
          ...(rel.info_url ? { infoUrl: rel.info_url } : {}),
          sizeBytes,
          seeders,
          leechers,
          ...(grabs !== null ? { grabs } : {}),
          ...(publishedAt ? { publishedAt } : {}),
          ...(narrators ? { narrators } : {}),
          ...(series ? { series } : {}),
          ...(typeof rel.extra?.abridged === 'boolean' ? { abridged: rel.extra.abridged } : {}),
          downloadUrl: directUrl,
          freeleech: true,
          primaryFileCount: 1,
          extra: {
            releasePayload: payload,
            bookMetadata: book,
            source: rel.source,
            sourceId: rawSourceId,
          },
        });
      }
    }

    if (releases.length === 0 && failedBooks === targetBooks.length && lastError) {
      throw host.fail('error', `Shelfmark release search failed: ${lastError}`);
    }

    // Rank results based on preferred format and availability, then limit
    return releases
      .sort((a, b) => rankFormat(a.format, preferredFormat) - rankFormat(b.format, preferredFormat))
      .slice(0, maxResults);
  },

  /**
   * Resolves the downloadable file for an approved release.
   *
   * @param {object} release - Chosen BookOrbit release.
   * @param {object} config - Indexer configuration.
   * @param {object} host - BookOrbit host helper.
   * @param {AbortSignal} [signal] - Cancellation signal.
   * @returns {Promise<{url: string, fileName: string, sizeBytes?: number, format?: string, headers?: object}>}
   */
  async resolveFile(release, config, host, signal) {
    const baseUrl = cleanUrl(config.baseUrl);
    const headers = makeHeaders(config);
    const downloadViaShelfmark = config.settings?.downloadViaShelfmark !== false;
    const directUrl = release.downloadUrl;

    // Reconstruct payload: first check extra, then try parsing guid (which we packed in search)
    let payload = release.extra?.releasePayload;
    if (!payload && release.guid) {
      try {
        payload = JSON.parse(release.guid);
      } catch (_) {
        // Guid was not JSON
      }
    }

    const defaultFormat = payload?.content_type === 'audiobook' ? 'm4b' : 'epub';
    const resolvedFormat = (release.format || payload?.format || defaultFormat).toLowerCase();
    const fileName = `${sanitizeFilename(release.title)}.${resolvedFormat}`;
    const isDirectHttp = !payload?.protocol || String(payload.protocol).toLowerCase() === 'http';

    // Fast path: if not downloading via Shelfmark and direct HTTP book URL exists
    if (!downloadViaShelfmark && isDirectHttp && directUrl && directUrl.startsWith('http')) {
      return {
        url: directUrl,
        fileName,
        sizeBytes: release.sizeBytes,
        format: resolvedFormat,
      };
    }

    if (!payload || !payload.source || !payload.source_id) {
      if (isDirectHttp && directUrl && directUrl.startsWith('http')) {
        return {
          url: directUrl,
          fileName,
          sizeBytes: release.sizeBytes,
          format: resolvedFormat,
        };
      }
      throw host.fail('error', `Release data for "${release.title}" is missing download information.`);
    }

    const rawSourceId = payload.source_id || payload.id;
    const sourceId = rawSourceId ? String(rawSourceId) : null;
    const rawTimeout = toNumber(config.settings?.pollTimeoutSeconds);
    const timeoutSec = rawTimeout !== null ? Math.max(5, rawTimeout) : 180;
    const startTime = Date.now();

    let queuedTaskId = null;
    let completedTaskId = null;
    const initialFailedIds = new Set();

    const makeLocalResult = (taskId) => ({
      url: `${baseUrl}/api/localdownload?id=${encodeURIComponent(taskId)}`,
      headers: { ...headers, Accept: '*/*' },
      fileName,
      sizeBytes: release.sizeBytes,
      format: resolvedFormat,
    });

    const matchTask = (taskId, task, strictTaskId) => {
      if (strictTaskId) {
        const target = String(strictTaskId);
        if (
          taskId === target ||
          String(task?.id) === target ||
          String(task?.task_id) === target
        ) {
          return true;
        }
        if (task?.task_id || task?.id) {
          return false;
        }
      }
      if (
        sourceId &&
        (taskId === sourceId || String(task?.source_id) === sourceId || String(task?.id) === sourceId)
      ) {
        return true;
      }
      if (!task?.source_id && task?.title && task.title === payload.title) {
        const taskFormat = (task.format || '').toLowerCase();
        return !taskFormat || !payload.format || taskFormat === payload.format.toLowerCase();
      }
      return false;
    };

    const getActiveBuckets = (statusData) => [
      statusData.active,
      statusData.queued,
      statusData.downloading,
      statusData.resolving,
    ].filter((b) => b && typeof b === 'object');

    // Step 0: Pre-check /api/status to snapshot historical failures and adopt active/completed tasks
    try {
      const preStatusRes = await safeHostFetch(host, `${baseUrl}/api/status`, { headers }, signal);
      if (preStatusRes.ok) {
        const preData = await preStatusRes.json().catch(() => ({}));
        const preFailed = preData.error || preData.failed || {};
        for (const tid of Object.keys(preFailed)) {
          initialFailedIds.add(tid);
        }

        const preCompleted = preData.complete || preData.completed || {};
        for (const [taskId, task] of Object.entries(preCompleted)) {
          if (matchTask(taskId, task, null)) {
            const checkUrl = `${baseUrl}/api/localdownload?id=${encodeURIComponent(taskId)}`;
            const headRes = await safeHostFetch(host, checkUrl, { method: 'HEAD', headers }, signal).catch(() => null);
            if (headRes && (headRes.ok || headRes.status === 405)) {
              return makeLocalResult(taskId);
            }
          }
        }

        for (const bucket of getActiveBuckets(preData)) {
          for (const [taskId, task] of Object.entries(bucket)) {
            if (matchTask(taskId, task, null)) {
              queuedTaskId = task?.task_id || task?.id || taskId;
              break;
            }
          }
          if (queuedTaskId) break;
        }
      }
    } catch (_) {
      if (signal?.aborted) {
        throw host.fail('timeout', 'Download resolution was aborted.');
      }
    }

    // Step 1: Queue the download in Shelfmark if not already adopted
    if (!queuedTaskId) {
      const downloadBody = {
        ...payload,
        ...(directUrl ? { download_url: directUrl } : {}),
        ...(release.infoUrl ? { info_url: release.infoUrl } : {}),
      };
      let queueRes;
      try {
        queueRes = await safeHostFetch(host, `${baseUrl}/api/releases/download`, {
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(downloadBody),
        }, signal);
      } catch (err) {
        if (signal?.aborted) {
          throw host.fail('timeout', 'Download request was cancelled.');
        }
        throw host.fail('unreachable', `Could not trigger download in Shelfmark: ${err.message}`);
      }

      if (!queueRes.ok) {
        if (queueRes.status === 401 || queueRes.status === 403) {
          throw host.fail('unauthorized', 'Shelfmark rejected authentication. Verify API key.');
        }
        const errBody = await queueRes.text().catch(() => '');
        // Recover from duplicate queue error by adopting the existing task from /api/status
        if (queueRes.status === 500 && /already in the download queue/i.test(errBody)) {
          const retryStatusRes = await safeHostFetch(host, `${baseUrl}/api/status`, { headers }, signal).catch(() => null);
          if (retryStatusRes?.ok) {
            const retryData = await retryStatusRes.json().catch(() => ({}));
            for (const bucket of getActiveBuckets(retryData)) {
              for (const [taskId, task] of Object.entries(bucket)) {
                if (matchTask(taskId, task, null)) {
                  queuedTaskId = task?.task_id || task?.id || taskId;
                  break;
                }
              }
              if (queuedTaskId) break;
            }
          }
        }
        if (!queuedTaskId) {
          throw host.fail('error', `Shelfmark download request failed (${queueRes.status}): ${errBody}`);
        }
      } else {
        const queueData = await queueRes.json().catch(() => ({}));
        queuedTaskId = queueData.task_id || queueData.taskId || queueData.id || null;
      }
    }

    // Step 2: Poll status until task is completed
    while (Date.now() - startTime < timeoutSec * 1000) {
      if (signal?.aborted) {
        throw host.fail('timeout', 'Download resolution was aborted.');
      }

      try {
        const statusRes = await safeHostFetch(host, `${baseUrl}/api/status`, { headers }, signal);
        if (statusRes.ok) {
          const statusData = await statusRes.json().catch(() => ({}));
          const completed = statusData.complete || statusData.completed || {};
          const failed = statusData.error || statusData.failed || {};

          for (const [taskId, task] of Object.entries(completed)) {
            if (matchTask(taskId, task, queuedTaskId)) {
              completedTaskId = taskId;
              break;
            }
          }

          if (completedTaskId) break;

          // If a previously failed task re-enters an active bucket, clear it from initialFailedIds
          // so a subsequent failure on this retry is caught immediately.
          for (const bucket of getActiveBuckets(statusData)) {
            for (const [taskId, task] of Object.entries(bucket)) {
              if (matchTask(taskId, task, queuedTaskId)) {
                initialFailedIds.delete(taskId);
              }
            }
          }

          for (const [taskId, task] of Object.entries(failed)) {
            if (initialFailedIds.has(taskId) && taskId !== String(queuedTaskId)) {
              continue;
            }
            if (matchTask(taskId, task, queuedTaskId)) {
              const reason = task?.error || task?.status || 'unknown error';
              throw host.fail('error', `Shelfmark reported download failed: ${reason}`);
            }
          }
        }
      } catch (pollErr) {
        if (pollErr.code) throw pollErr; // Re-throw host.fail
        if (signal?.aborted) {
          throw host.fail('timeout', 'Download resolution was aborted.');
        }
        // Transient network issue while polling, retry
      }

      await sleep(2500, signal);
    }

    // If completed in Shelfmark, return local download proxy URL
    if (completedTaskId) {
      return makeLocalResult(completedTaskId);
    }

    throw host.fail(
      'timeout',
      `Timed out waiting for Shelfmark to finish downloading "${release.title}" after ${timeoutSec} seconds.`
    );
  },
};

/** Helpers */

function cleanUrl(url) {
  if (!url) return 'http://localhost:8084';
  const trimmed = String(url).trim().replace(/\/+$/, '');
  if (!trimmed) return 'http://localhost:8084';
  return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

function makeHeaders(config) {
  const headers = {
    Accept: 'application/json',
    'User-Agent': USER_AGENT,
  };
  const apiKey = String(config.settings?.apiKey || config.credential || '').trim();
  if (apiKey) {
    headers['X-Api-Key'] = apiKey;
    headers['Authorization'] = `Bearer ${apiKey}`;
  }
  return headers;
}

function parsePeers(rel) {
  let seeders = toNumber(rel.seeders);
  let leechers = toNumber(rel.leechers);
  if ((seeders === null || leechers === null) && typeof rel.peers === 'string') {
    const match = rel.peers.trim().match(/^(\d+)\s*\/\s*(\d+)$/);
    if (match) {
      if (seeders === null) seeders = Number(match[1]);
      if (leechers === null) leechers = Number(match[2]);
    }
  }
  return { seeders, leechers };
}

function parseNarrators(raw) {
  if (!raw) return null;
  if (Array.isArray(raw)) {
    const list = raw.map((n) => String(n).trim()).filter(Boolean);
    return list.length > 0 ? list : null;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const list = raw.split(/,\s*(?=[A-Z\p{L}])/u).map((n) => n.trim()).filter(Boolean);
    return list.length > 0 ? list : null;
  }
  return null;
}

function parseSeries(name, position) {
  if (typeof name !== 'string' || !name.trim()) return null;
  const entry = { name: name.trim() };
  if (position !== undefined && position !== null && String(position).trim() !== '') {
    entry.position = String(position).trim();
  }
  return [entry];
}

function rankFormat(format, preferred) {
  if (!format) return 99;
  const f = format.toLowerCase();
  if (preferred !== 'any' && f === preferred) return 0;
  const idx = FORMAT_PREFERENCE.indexOf(f);
  return idx === -1 ? 50 : idx + 1;
}

function sanitizeFilename(title) {
  return (
    String(title || 'book')
      .replace(/[^\p{L}\p{N}\s._-]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 100) || 'book'
  );
}

function toNumber(val) {
  if (val === undefined || val === null || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function parseSizeBytes(val) {
  const direct = toNumber(val);
  if (direct !== null) return direct;
  if (typeof val !== 'string') return null;

  const match = val.trim().match(/^(\d+(?:[.,]\d+)?)\s*(B|KB|KiB|MB|MiB|GB|GiB)$/i);
  if (!match) return null;

  const amount = Number(match[1].replace(',', '.'));
  if (!Number.isFinite(amount)) return null;

  const unit = match[2].toUpperCase();
  const multipliers = {
    B: 1,
    KB: 1024,
    KIB: 1024,
    MB: 1024 ** 2,
    MIB: 1024 ** 2,
    GB: 1024 ** 3,
    GIB: 1024 ** 3,
  };
  return Math.round(amount * (multipliers[unit] || 1));
}

function safeHostFetch(host, url, options = {}, signal) {
  if (signal?.aborted) {
    return Promise.reject(new Error('Aborted'));
  }
  const fetchPromise = host.fetch(url, options);
  if (!signal || typeof signal.addEventListener !== 'function') {
    return fetchPromise;
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error('Aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    fetchPromise.then(
      (res) => {
        signal.removeEventListener('abort', onAbort);
        resolve(res);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function normalizeAuthor(author) {
  if (!author) return '';
  let cleaned = String(author)
    .replace(/,\s*(?:\d{4}\s*-\s*(?:\d{4})?|(?:b\.|d\.|ca\.|fl\.)\s*\d{4})\s*\.?$/i, '')
    .trim();
  // Flip "Last, First" when there is a single comma
  const parts = cleaned.split(',');
  if (parts.length === 2 && parts[0].trim() && parts[1].trim()) {
    cleaned = `${parts[1].trim()} ${parts[0].trim()}`;
  }
  return cleaned.replace(/\s+/g, ' ').trim();
}

function extractIsbn(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const raw = obj.isbn13 || (Array.isArray(obj.isbn13s) ? obj.isbn13s[0] : null) || obj.isbn || obj.isbn10 || null;
  if (!raw) return null;
  const digits = String(raw).replace(/[^0-9Xx]/g, '');
  return digits.length === 10 || digits.length === 13 ? digits : null;
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    let timer;
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}
