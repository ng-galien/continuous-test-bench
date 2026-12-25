// Collecteur léger de couverture ligne-par-ligne pour Node.js, corrélé au W3C traceparent.
// Chemin chaud sans Map ni Set : AsyncLocalStorage -> tableau plat Uint8Array par fichier (`arr[line] = 1`).
//
// Activation :
//   NODE_OPTIONS="--import /opt/ctb-coverage/ctb-node-coverage.mjs"
//   CTB_COVERAGE_URL="http://banc-distant:4471/v1/coverage"
//   CTB_COVERAGE_SERVICE="budget-client"             (optionnel, repli sur OTEL_SERVICE_NAME)
//   CTB_COVERAGE_ROOT="/app"                         (optionnel, repli sur process.cwd())
//   CTB_COVERAGE_INCLUDE="budget/**,web-commun/**"   (optionnel, wildcards *, **, ? ou /regex/, ! pour exclure)
//   CTB_COVERAGE_EXCLUDE="**/*.test.mjs"             (optionnel, wildcards ou /regex/)
//
// Sans CTB_COVERAGE_URL, ce module ne fait rien (zéro surcoût).
import { AsyncLocalStorage } from 'node:async_hooks';
import http from 'node:http';
import moduleApi from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { instrumentSource } from './instrument.mjs';
import { createPathMatcher } from './matcher.mjs';

const coverageUrl = (process.env.CTB_COVERAGE_URL || '').trim();

if (coverageUrl && !globalThis.__CTB_COV_INSTALLED__) {
  globalThis.__CTB_COV_INSTALLED__ = true;

  const serviceName = (process.env.CTB_COVERAGE_SERVICE || process.env.OTEL_SERVICE_NAME || 'node-service').trim();
  const rootDir = path.resolve(process.env.CTB_COVERAGE_ROOT || process.cwd());
  const flushMs = Math.max(50, Number(process.env.CTB_COVERAGE_FLUSH_MS || 200) || 200);
  const pathMatches = createPathMatcher(process.env.CTB_COVERAGE_INCLUDE || '', process.env.CTB_COVERAGE_EXCLUDE || '');
  const selfDir = path.dirname(fileURLToPath(import.meta.url));

  /** @type {AsyncLocalStorage<{ traceId: string; files: (Uint8Array | undefined)[]; touched: boolean }>} */
  const als = new AsyncLocalStorage();
  /** @type {string[]} */
  const filesById = [];
  /** @type {number[]} */
  const fileMaxLines = [];
  /** @type {Map<string, number>} */
  const idByFile = new Map();
  /** @type {{ traceId: string; files: (Uint8Array | undefined)[]; touched: boolean }[]} */
  const completed = [];

  function registerFile(relPath, lineCount) {
    let id = idByFile.get(relPath);
    if (id === undefined) {
      id = filesById.length;
      filesById.push(relPath);
      fileMaxLines.push(lineCount + 2);
      idByFile.set(relPath, id);
    } else if (lineCount + 2 > fileMaxLines[id]) {
      fileMaxLines[id] = lineCount + 2;
    }
    return id;
  }

  /** Chemin chaud O(1) : 1 lecture ALS + 1 écriture Uint8Array, zéro Map/Set/GC. */
  globalThis.__ctbCov = function recordHit(fileId, line) {
    const buf = als.getStore();
    if (!buf) return;
    let arr = buf.files[fileId];
    if (!arr) {
      arr = new Uint8Array(fileMaxLines[fileId] || line + 16);
      buf.files[fileId] = arr;
      buf.touched = true;
    }
    if (line < arr.length) arr[line] = 1;
  };

  const MAX_QUEUED = 256;
  let inFlight = false;
  let backoffUntil = 0;
  let backoffDelay = 1000;

  function postJson(payload) {
    if (inFlight || Date.now() < backoffUntil) return;
    inFlight = true;
    fetch(coverageUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(1500),
    })
      .then((res) => {
        if (res.ok) {
          backoffUntil = 0;
          backoffDelay = 1000;
        } else {
          backoffUntil = Date.now() + backoffDelay;
          backoffDelay = Math.min(30_000, backoffDelay * 2);
        }
      })
      .catch(() => {
        backoffUntil = Date.now() + backoffDelay;
        backoffDelay = Math.min(30_000, backoffDelay * 2);
      })
      .finally(() => {
        inFlight = false;
      });
  }

  function sendReady() {
    postJson({ service: serviceName, ready: true });
  }

  let flushScheduled = false;

  function flush() {
    flushScheduled = false;
    if (!completed.length) return;
    if (inFlight || Date.now() < backoffUntil) {
      completed.length = 0;
      return;
    }
    const batch = completed.splice(0, completed.length);
    /** @type {Map<string, Map<number, Uint8Array>>} */
    const byTrace = new Map();
    for (const buf of batch) {
      let fMap = byTrace.get(buf.traceId);
      if (!fMap) {
        fMap = new Map();
        byTrace.set(buf.traceId, fMap);
      }
      for (let fid = 0; fid < buf.files.length; fid++) {
        const arr = buf.files[fid];
        if (!arr) continue;
        const prev = fMap.get(fid);
        if (!prev) {
          fMap.set(fid, arr);
        } else {
          const len = Math.min(prev.length, arr.length);
          for (let i = 1; i < len; i++) prev[i] |= arr[i];
        }
      }
    }
    const entries = [];
    for (const [traceId, fMap] of byTrace) {
      const files = [];
      for (const [fid, arr] of fMap) {
        const relPath = filesById[fid];
        if (!relPath) continue;
        const lines = [];
        for (let i = 1; i < arr.length; i++) if (arr[i]) lines.push(i);
        if (lines.length) files.push({ path: relPath, side: 'server', lines });
      }
      if (files.length) entries.push({ service: serviceName, traceId, files });
    }
    if (entries.length) void postJson({ service: serviceName, entries });
  }

  function scheduleFlush() {
    if (flushScheduled) return;
    flushScheduled = true;
    setTimeout(flush, 20).unref();
  }

  sendReady();
  setTimeout(sendReady, 2000).unref();
  setInterval(sendReady, 60_000).unref();
  setInterval(flush, flushMs).unref();

  function hexVal(code) {
    if (code >= 48 && code <= 57) return code - 48;
    if (code >= 97 && code <= 102) return code - 87;
    if (code >= 65 && code <= 70) return code - 55;
    return -1;
  }

  /** Parseur W3C traceparent sans regex (ignore les traces non échantillonnées `-00`). */
  function parseTraceparentFast(header) {
    if (typeof header !== 'string') return null;
    const s = header.trim();
    if (s.length !== 55) return null;
    if (s.charCodeAt(0) !== 48 || s.charCodeAt(1) !== 48 || s.charCodeAt(2) !== 45 || s.charCodeAt(35) !== 45 || s.charCodeAt(52) !== 45) {
      return null;
    }
    const lo = hexVal(s.charCodeAt(54));
    const hi = hexVal(s.charCodeAt(53));
    if (lo < 0 || hi < 0 || (lo & 1) === 0) return null;
    for (let i = 3; i < 35; i++) if (hexVal(s.charCodeAt(i)) < 0) return null;
    return s.slice(3, 35).toLowerCase();
  }

  const origEmit = http.Server.prototype.emit;
  http.Server.prototype.emit = function ctbCovEmit(event, ...args) {
    if (event === 'request' && args[0] && args[1]) {
      const req = args[0];
      const res = args[1];
      const traceId = parseTraceparentFast(req.headers?.traceparent);
      if (traceId) {
        const buf = { traceId, files: new Array(filesById.length), touched: false };
        res.once('finish', () => {
          if (buf.touched && completed.length < MAX_QUEUED) {
            completed.push(buf);
            scheduleFlush();
          }
        });
        return als.run(buf, () => origEmit.call(this, event, ...args));
      }
    }
    return origEmit.call(this, event, ...args);
  };

  function shouldInstrumentFile(absPath) {
    if (!absPath) return false;
    const resolved = path.resolve(absPath);
    if (resolved.startsWith(selfDir + path.sep) || resolved === selfDir) return false;
    if (!resolved.startsWith(rootDir + path.sep)) return false;
    if (resolved.includes(`${path.sep}node_modules${path.sep}`)) return false;
    if (!/\.(?:mjs|js|cjs)$/i.test(resolved)) return false;
    const relPath = path.relative(rootDir, resolved).split(path.sep).join('/');
    return pathMatches(relPath);
  }

  if (typeof moduleApi.registerHooks === 'function') {
    moduleApi.registerHooks({
      load(url, context, nextLoad) {
        const result = nextLoad(url, context);
        if (!url.startsWith('file://') || !result || result.source == null) return result;
        if (result.format !== 'module' && result.format !== 'commonjs') return result;
        let absPath;
        try {
          absPath = fileURLToPath(url);
        } catch {
          return result;
        }
        if (!shouldInstrumentFile(absPath)) return result;
        const source = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString('utf8');
        let lineCount = 1;
        for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) lineCount++;
        const relPath = path.relative(rootDir, absPath).split(path.sep).join('/');
        const fileId = registerFile(relPath, lineCount);
        const instrumented = instrumentSource(source, fileId, result.format === 'commonjs' ? 'script' : 'module');
        if (!instrumented) return result;
        return { ...result, source: instrumented };
      },
    });
  }
}
