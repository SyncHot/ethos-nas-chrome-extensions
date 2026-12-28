#!/usr/bin/env node
/**
 * Real-browser regression test for download interception (issue #2).
 *
 * Loads the actual extension into Chrome, seeds settings through the service
 * worker and clicks download links on a mock "site" served over HTTP, while a
 * mock NAS records every task. Verifies that the per-site exception list
 * really stops capture — including downloads whose URL redirects to another
 * host (the bug behind #2: only the post-redirect URL was checked, so a file
 * served through a redirect/CDN from a disabled site still reached the NAS).
 *
 *   CHROME_PATH=/path/to/chrome node tests/e2e-download.js
 *
 * Requires a FULL Chrome/Chromium binary (not chrome-headless-shell): only
 * the full browser loads unpacked extensions in headless mode. The test is
 * skipped when CHROME_PATH is not set, so CI without a browser stays green —
 * the static guard + Node probes in tests/test_extension.py cover the helper
 * logic there.
 *
 * Gotcha (do not "simplify"): controlling downloads through CDP
 * `Browser.setDownloadBehavior` makes Chrome bypass
 * `chrome.downloads.onDeterminingFilename` entirely — the download directory
 * is pre-seeded via the profile's Preferences file instead.
 */
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const puppeteer = require("puppeteer");

const REPO = path.resolve(__dirname, "..");
const CHROME = process.env.CHROME_PATH || "";
const DOWNLOADS = fs.mkdtempSync(path.join(os.tmpdir(), "ethos-ext-dl-"));
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), "ethos-ext-profile-"));

const failures = [];

function check(name, ok, detail = "") {
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${name}${ok || !detail ? "" : " — " + detail}`);
  if (!ok) failures.push(name);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

// ── Mock NAS: records every task the extension forwards ─────────────────────
const tasks = [];
const nas = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => { chunks.push(chunk); });
  req.on("end", () => {
    const url = req.url || "";
    // Keep the raw bytes too — multipart .torrent uploads are binary and the
    // string form would mangle them (#3 assertions check the bencode magic).
    const raw = Buffer.concat(chunks);
    if (req.method === "POST" && url.startsWith("/api/downloads/tasks")) {
      tasks.push({ at: Date.now(), url, body: raw.toString("utf8"), raw });
      res.writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ ok: true, task: { id: tasks.length } }));
      return;
    }
    if (url.startsWith("/api/downloads/config")) {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ categories: [] }));
      return;
    }
    if (url.startsWith("/api/downloads/summary")) {
      res.writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ active: 0, total: tasks.length }));
      return;
    }
    res.writeHead(404).end("{}");
  });
});

// ── Mock site: page host "localhost", redirect target "127.0.0.1" ───────────
// Two host strings for the same machine, so a redirect crosses the host
// boundary exactly like a CDN/file-host hand-off does.
const PAGE = `<!doctype html><meta charset="utf-8"><title>site</title>
<a id="same" href="/file.zip">same-host zip</a>
<a id="redir" href="/redir">cross-host redirect zip</a>`;

// ── Private-tracker-style torrent endpoint (#3) ─────────────────────────────
// pornolab dl.php?t=N serves the .torrent only to a logged-in browser
// session; an anonymous fetch gets the login page. The extension's probe must
// notice the difference and upload the bytes instead of queueing a plain task.
function bencodeStr(value) {
  return `${Buffer.byteLength(value)}:${value}`;
}
const TORRENT_BYTES = Buffer.from(
  "d" +
  bencodeStr("announce") + bencodeStr("udp://tracker.test.local:2710") +
  bencodeStr("creation date") + "i1798400000e" +
  bencodeStr("info") + "d" +
  bencodeStr("name") + bencodeStr("Test VR Movie 8K LR.mp4") +
  bencodeStr("length") + "i2147483648e" +
  bencodeStr("piece length") + "i262144e" +
  bencodeStr("pieces") + "0:" +
  "e",
  "latin1",
);
const LOGIN_PAGE = "<!DOCTYPE html><html lang=\"ru\"><head><title>test.site — login</title></head><body>Log in</body></html>";

let sitePort = 0;
const site = http.createServer((req, res) => {
  const url = (req.url || "").split("?")[0];
  if (url === "/page.html") {
    res.writeHead(200, { "Content-Type": "text/html" }).end(PAGE);
    return;
  }
  if (url === "/redir") {
    res.writeHead(302, { Location: `http://127.0.0.1:${sitePort}/file2.zip` }).end();
    return;
  }
  if (url === "/file.zip" || url === "/file2.zip") {
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${url.slice(1)}"`,
      "Content-Length": "1024",
    }).end(Buffer.alloc(1024, 7));
    return;
  }
  // #3: extensionless torrent endpoint — session cookie decides torrent vs login.
  if (url === "/dl.php") {
    const params = new URL(req.url, "http://localhost").searchParams;
    const t = params.get("t") || "";
    const cookie = req.headers.cookie || "";
    // t=2 simulates an expired session: always the login redirect.
    const loggedIn = t !== "2" && /session=abc123/.test(cookie);
    if (!loggedIn) {
      res.writeHead(302, { Location: `/login.php?redirect=${encodeURIComponent(req.url || "")}` }).end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="[test.site].t${t}.torrent"`,
      "Content-Length": String(TORRENT_BYTES.length),
    }).end(TORRENT_BYTES);
    return;
  }
  if (url === "/login.php") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(LOGIN_PAGE);
    return;
  }
  if (url === "/plain.html") {
    res.writeHead(200, { "Content-Type": "text/html" })
      .end("<!DOCTYPE html><html><body><p>plain page</p></body></html>");
    return;
  }
  res.writeHead(404).end("no");
});

// ── #3: private-tracker torrent endpoints (pornolab dl.php?t=N) ─────────────
// Drives the real send path (runtime "send" message → sendMany → sendOne)
// from the page's isolated world, exactly like the content script does.
async function torrentProbeCases({ worker, browser, sitePort, tasks }) {
  const sendViaPage = async (url) => {
    const tabs = await worker.evaluate(() => chrome.tabs.query({}));
    const tab = tabs.find((t) => (t.url || "").includes("/page.html"));
    if (!tab || !tab.id) throw new Error("test page tab not found");
    const raw = await worker.evaluate(async (tabId, target) => {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: (u) => chrome.runtime.sendMessage({ type: "send", urls: [u], options: {} }),
        args: [target],
      });
      return results && results[0] ? results[0].result : null;
    }, tab.id, url);
    return raw;
  };

  // With the browser session cookie the endpoint returns a real .torrent —
  // the probe must upload it via /tasks/torrent, not queue a plain task.
  await browser.defaultBrowserContext().setCookie({
    name: "session", value: "abc123", url: `http://localhost:${sitePort}/`,
  });
  const probed = await sendViaPage(`http://localhost:${sitePort}/dl.php?t=1`);
  await sleep(400);
  const torrentTasks = tasks.filter((t) => t.url.startsWith("/api/downloads/tasks/torrent"));
  check("probe: session-cookie torrent endpoint uploads via /tasks/torrent",
    torrentTasks.length === 1 && torrentTasks[0].raw.includes(Buffer.from("d8:announce")),
    JSON.stringify({ probed, seen: tasks.map((t) => t.url) }));
  check("probe: no plain task for the torrent endpoint",
    !tasks.some((t) => t.url === "/api/downloads/tasks" && t.body.includes("dl.php")),
    JSON.stringify(tasks.map((t) => t.url)));

  // Expired session (always the login redirect): fail open to a plain task.
  const fallback = await sendViaPage(`http://localhost:${sitePort}/dl.php?t=2`);
  await sleep(400);
  check("probe: login-page response falls back to a plain task",
    tasks.some((t) => t.url === "/api/downloads/tasks" && t.body.includes("dl.php?t=2")),
    JSON.stringify({ fallback, seen: tasks.map((t) => t.url) }));

  // A normal HTML page link is unaffected by the probe.
  const plain = await sendViaPage(`http://localhost:${sitePort}/plain.html`);
  await sleep(400);
  check("probe: HTML page link still queues a plain task",
    tasks.some((t) => t.url === "/api/downloads/tasks" && t.body.includes("plain.html")),
    JSON.stringify({ plain, seen: tasks.map((t) => t.url) }));
}

async function main() {
  if (!CHROME || !fs.existsSync(CHROME)) {
    console.log("SKIP: set CHROME_PATH to a full Chrome/Chromium binary to run the e2e download test.");
    return;
  }

  const nasPort = await listen(nas);
  sitePort = await listen(site);
  // The page must be served on "localhost" so hostOf(page) === "localhost",
  // while the redirect target uses 127.0.0.1 (a different host string).
  const pageUrl = `http://localhost:${sitePort}/page.html`;

  fs.mkdirSync(path.join(PROFILE, "Default"), { recursive: true });
  fs.writeFileSync(path.join(PROFILE, "Default", "Preferences"), JSON.stringify({
    download: { default_directory: DOWNLOADS, prompt_for_download: false },
  }));

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    userDataDir: PROFILE,
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      `--load-extension=${REPO}`,
      "--disable-extensions-except=" + REPO,
    ],
  });

  try {
    // The extension service worker doubles as the storage seeder.
    let swTarget = null;
    for (let i = 0; i < 40 && !swTarget; i += 1) {
      swTarget = browser.targets().find(
        (t) => t.type() === "service_worker" && t.url().startsWith("chrome-extension://"),
      );
      if (!swTarget) await sleep(250);
    }
    if (!swTarget) throw new Error("extension service worker not found");

    const worker = await swTarget.worker();
    const seed = (patch) => worker.evaluate((settings) => {
      return chrome.storage.local.get("settings").then((stored) => {
        const next = { ...stored.settings, ...settings };
        return chrome.storage.local.set({ settings: next });
      });
    }, patch);

    await seed({
      nasUrl: `http://127.0.0.1:${nasPort}`,
      apiKey: "test-key",
      interceptDownloads: true,
      interceptMode: "files",
      notify: false,
      disabledSites: [],
    });
    await sleep(500); // let the worker pick the change up via storage.onChanged

    const page = await browser.newPage();
    await page.goto(pageUrl, { waitUntil: "networkidle0" });

    async function clickAndWatch(selector) {
      const before = tasks.length;
      const filesBefore = fs.readdirSync(DOWNLOADS).length;
      await page.click(selector);
      for (let i = 0; i < 30; i += 1) {
        await sleep(200);
        if (tasks.length > before || fs.readdirSync(DOWNLOADS).length > filesBefore) break;
      }
      await sleep(800); // let a late NAS task land
      return { sent: tasks.length - before, downloaded: fs.readdirSync(DOWNLOADS).length - filesBefore };
    }

    // Baseline: capture enabled everywhere → the same-host zip reaches the NAS.
    const base = await clickAndWatch("#same");
    check("baseline: captured download creates a NAS task",
      base.sent === 1 && base.downloaded === 0, JSON.stringify(base));

    // Per-site exception on (the key the popup toggle writes).
    await seed({ disabledSites: ["localhost"] });
    await sleep(500);

    const disabledSame = await clickAndWatch("#same");
    check("disabled site: same-host download stays in the browser",
      disabledSame.sent === 0 && disabledSame.downloaded >= 1, JSON.stringify(disabledSame));

    // The regression from #2: the file URL sits on another host after a
    // redirect, but the page that started it is disabled.
    const disabledRedir = await clickAndWatch("#redir");
    check("disabled site: cross-host redirect download stays in the browser",
      disabledRedir.sent === 0 && disabledRedir.downloaded >= 1, JSON.stringify(disabledRedir));

    // Re-enabling must restore capture.
    await seed({ disabledSites: [] });
    await sleep(500);
    const reenabled = await clickAndWatch("#same");
    check("re-enabled site: capture works again",
      reenabled.sent === 1 && reenabled.downloaded === 0, JSON.stringify(reenabled));

    await torrentProbeCases({ worker, browser, sitePort, tasks });
  } finally {
    await browser.close();
    nas.close();
    site.close();
    fs.rmSync(DOWNLOADS, { recursive: true, force: true });
    fs.rmSync(PROFILE, { recursive: true, force: true });
  }

  if (failures.length) {
    console.log(`\n${failures.length} failure(s): ${failures.join(", ")}`);
    process.exit(1);
  }
  console.log("\nE2E download test passed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
