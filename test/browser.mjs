// Browser smoke test: build the fixture, serve it the way a static host does,
// and drive the widgets in headless Chrome.
//
// The other tests assert on generated files, which is how two "finished"
// features shipped broken: data files for `%` ids that no request could
// reach, and (in the ecmarkup fork) a widget that never initialised. Both
// produce correct-looking output; only a browser talking to a server sees
// the failure. So this test fetches what the page fetches and clicks what a
// reader clicks, for the single-page build and for a multipage subpage, under
// a path prefix like the one GitHub Pages serves the site from.
//
// Needs a Chrome/Chromium binary: $CHROME_PATH, or one of the usual names on
// $PATH. Set REQUIRE_BROWSER=1 (CI does) to fail rather than skip without one.
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { buildSite } from '../lib/build.mjs';

const require = createRequire(import.meta.url);
const { sectionFileName } = require('../assets/versionBarCore.js');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PREFIX = '/ecma262-plus';
const PERCENT_ID = 'sec-%widgetprototype%.next';
const OLD_TEXT = 'Text of the clause as published in the old edition.';

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  for (const name of ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser']) {
    try {
      return execFileSync('which', [name], { encoding: 'utf8' }).trim();
    } catch {
      // try the next name
    }
  }
  return null;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

// Minimal static host: percent-decodes the request path exactly once and
// looks the result up on disk, like GitHub Pages.
function serve(root) {
  const server = http.createServer((req, res) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (pathname === '/favicon.ico') {
      res.writeHead(204).end(); // browsers ask unprompted; not the site's concern
      return;
    }
    if (!pathname.startsWith(PREFIX + '/')) {
      res.writeHead(404).end();
      return;
    }
    let file = path.join(root, pathname.slice(PREFIX.length));
    if (!file.startsWith(root + path.sep)) {
      res.writeHead(403).end();
      return;
    }
    if (pathname.endsWith('/')) file = path.join(file, 'index.html');
    fs.readFile(file, (err, body) => {
      if (err) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, {
        'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      });
      res.end(body);
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function writeFixtures(dir) {
  const dataDir = path.join(dir, 'version-bar-data');
  fs.mkdirSync(dataDir, { recursive: true });
  const manifestPath = path.join(dir, 'manifest.json');
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      schemaVersion: 2,
      versions: [
        { key: 'es15', label: 'ES2024 (15th)', url: 'https://262.ecma-international.org/15.0/' },
        { key: 'es16', label: 'ES2025 (16th)' },
      ],
      sections: {
        [PERCENT_ID]: { presentIn: ['es15', 'es16'], stats: { es15: [1, 0], es16: [1, 1] } },
      },
    }),
  );
  const block = text => ({
    skeleton: '<!--vb:0-->',
    blocks: [`<p>${text}</p>`],
    keys: [text],
    blame: [0],
  });
  fs.writeFileSync(
    path.join(dataDir, sectionFileName(PERCENT_ID)),
    JSON.stringify({
      schemaVersion: 2,
      versions: { es15: block(OLD_TEXT), es16: block('Text as of the newer edition.') },
    }),
  );
  const implLinksPath = path.join(dir, 'impl-links.json');
  fs.writeFileSync(
    implLinksPath,
    JSON.stringify({
      meta: {
        engines: {
          v8: { label: 'V8', tag: '1.2.3', templates: { gh: 'https://example.invalid/{path}#L{line}' } },
        },
      },
      clauses: { [PERCENT_ID]: { v8: [{ t: 'entry', p: 'src/widget.cc', l: 7 }] } },
    }),
  );
  return { manifestPath, implLinksPath };
}

// Exercise one page. `label` names it in failure messages.
async function checkPage(browser, url, label) {
  const page = await browser.newPage();
  const problems = [];
  page.on('pageerror', err => problems.push(`uncaught: ${err.message}`));
  page.on('console', msg => {
    if (msg.type() === 'error') problems.push(`console.error: ${msg.text()}`);
  });
  page.on('response', res => {
    if (res.status() >= 400) problems.push(`HTTP ${res.status()} ${res.url()}`);
  });
  page.on('requestfailed', req => problems.push(`request failed: ${req.url()}`));

  const step = async (what, fn) => {
    try {
      return await fn();
    } catch (err) {
      throw new Error(`${label}: ${what}: ${err.message}\n  page problems: ${JSON.stringify(problems)}`);
    }
  };

  await step('load', () => page.goto(url, { waitUntil: 'networkidle0' }));

  // --- version bar: the `%` clause's past text is fetched and shown ---------
  const bar = `.version-bar[data-section-id="${PERCENT_ID}"]`;
  await step('version bar present', () => page.waitForSelector(bar, { timeout: 5000 }));
  await step('open the old edition', async () => {
    await page.click(`${bar} .version-segment[data-version="es15"]`);
    await page.waitForFunction(
      (sel, text) => document.querySelector(sel)?.parentNode.textContent.includes(text),
      { timeout: 5000 },
      bar,
      OLD_TEXT,
    );
  });
  await step('old edition is attributed to its source', async () => {
    const source = await page.evaluate(sel => {
      const el = document.querySelector(sel).nextElementSibling.querySelector('.vv-source');
      const link = el.querySelector('a');
      return { text: el.textContent, href: link && link.href, linkText: link && link.textContent };
    }, bar);
    if (!source.text.includes('© Ecma International')) throw new Error('no copyright line: ' + source.text);
    if (source.href !== 'https://262.ecma-international.org/15.0/') throw new Error('bad source link: ' + source.href);
    if (source.linkText !== 'ECMA-262 ES2024 (15th)') throw new Error('bad link text: ' + source.linkText);
  });

  // --- impl links: button attaches, panel lists the engine link -------------
  await step('impl button attached', () =>
    page.waitForSelector(`[id="${PERCENT_ID}"] > h1 .impl-links-btn`, { timeout: 5000 }),
  );
  await step('impl panel opens with a link', async () => {
    await page.click(`[id="${PERCENT_ID}"] > h1 .impl-links-btn`);
    await page.waitForSelector('.impl-links-panel a.impl-links-link', { timeout: 5000 });
    const href = await page.$eval('.impl-links-panel a.impl-links-link', a => a.href);
    assert.strictEqual(href, 'https://example.invalid/src/widget.cc#L7');
  });

  // --- search (runs on the patched-in worker): finds the clause by title ----
  await step('search returns the clause', async () => {
    await page.keyboard.press('Escape');
    await page.evaluate(() => {
      const box = document.getElementById('menu-search-box');
      box.value = 'WidgetProto';
      box.dispatchEvent(new Event('keyup', { bubbles: true }));
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.waitForFunction(
      () => /WidgetPrototype/.test(document.getElementById('menu-search-results')?.textContent ?? ''),
      { timeout: 5000 },
    );
  });

  assert.deepStrictEqual(problems, [], `${label}: page reported problems`);
  await page.close();
}

const chrome = findChrome();
if (chrome == null) {
  if (process.env.REQUIRE_BROWSER) {
    console.error('browser: no Chrome/Chromium found and REQUIRE_BROWSER is set');
    process.exit(1);
  }
  console.log('browser: skipped (no Chrome/Chromium found; set CHROME_PATH)');
  process.exit(0);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'site-tools-browser-'));
let server;
let browser;
try {
  const { manifestPath, implLinksPath } = writeFixtures(path.join(tmp, 'fixtures'));
  const common = {
    infile: path.join(HERE, 'fixtures', 'browser-spec.html'),
    versionBarManifestPath: manifestPath,
    implLinksDataPath: implLinksPath,
  };
  await buildSite({ ...common, outDir: path.join(tmp, 'site', 'single') });
  await buildSite({ ...common, outDir: path.join(tmp, 'site', 'multi'), multipage: true });

  server = await serve(path.join(tmp, 'site'));
  const origin = `http://127.0.0.1:${server.address().port}${PREFIX}`;
  browser = await puppeteer.launch({
    executablePath: chrome,
    headless: true,
    args: ['--no-sandbox'],
  });

  await checkPage(browser, `${origin}/single/`, 'single page');

  const subpages = fs
    .readdirSync(path.join(tmp, 'site', 'multi', 'multipage'))
    .filter(f => f.endsWith('.html'))
    .filter(f =>
      fs.readFileSync(path.join(tmp, 'site', 'multi', 'multipage', f), 'utf8').includes(`id="${PERCENT_ID}"`),
    );
  assert.strictEqual(subpages.length, 1, `expected one multipage subpage with the clause, got ${subpages}`);
  await checkPage(browser, `${origin}/multi/multipage/${subpages[0]}`, 'multipage subpage');

  console.log('browser: all assertions passed');
} finally {
  await browser?.close();
  server?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
