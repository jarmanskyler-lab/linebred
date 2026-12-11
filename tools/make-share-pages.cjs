#!/usr/bin/env node
/*
 * Builds one self-contained shareable page per active animal.
 *
 * The snapshot is taken by driving the real app in a headless browser and
 * pressing its own Share button, so these pages cannot disagree with what
 * LineBred shows. Reimplementing the kinship maths here would have been
 * faster to write and wrong the first time the two drifted apart.
 *
 * Output: p/<id>.html per animal, p/index.json listing the ids.
 * Usage:  node tools/make-share-pages.cjs [--limit N] [--port 8777]
 */
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { chromium } = require("playwright");

const ROOT = path.resolve(__dirname, "..");
const OUT = path.join(ROOT, "p");
const args = process.argv.slice(2);
const argv = (k, d) => {
  const i = args.indexOf("--" + k);
  return i >= 0 ? args[i + 1] : d;
};
const LIMIT = parseInt(argv("limit", "0"), 10);
const PORT = argv("port", "8777");
const BASE = "http://127.0.0.1:" + PORT;
const SITE = "https://jarmanskyler-lab.github.io/linebred";

const esc = (s) =>
  String(s == null ? "" : s).replace(/[&<>"]/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
  );

function pageFor(tpl, snap, brand) {
  const a = snap.a || {};
  const bits = [];
  if (a.x) bits.push(a.x);
  if (a.r) bits.push("Reg " + a.r);
  if (snap.c != null) bits.push("COI " + Number(snap.c).toFixed(2) + "%");
  (snap.f || []).forEach((f) => bits.push(f.sn + " " + Number(f.b).toFixed(1) + "%"));
  // Pedigree line, same wording as the app: traced generations, slots filled
  // of 2,046, then either "AHA complete" or the unresolved count.
  if (snap.pt) {
    const n = (v) => Number(v).toLocaleString("en-US");
    const [tg, fl, tot, un] = snap.pt;
    bits.push("Pedigree: " + tg + (tg === 1 ? " generation" : " generations") + " · " + n(fl) + " of " + n(tot) + " · " +
      (un ? n(un) + (un === 1 ? " unresolved slot" : " unresolved slots") : fl === 0 ? "no parents on record at AHA" : "AHA complete"));
  } else bits.push((snap.g || 5) + "-generation pedigree");
  const title = a.n + " · " + (brand.name || "Herd Book");
  const desc = bits.join(" · ");

  const head =
    "<title>" + esc(title) + "</title>\n" +
    '<meta name="description" content="' + esc(desc) + '">\n' +
    '<meta property="og:title" content="' + esc(a.n) + '">\n' +
    '<meta property="og:description" content="' + esc(desc) + '">\n' +
    '<meta property="og:site_name" content="' + esc(brand.name || "LineBred") + '">\n' +
    '<meta property="og:type" content="profile">\n' +
    '<meta property="og:image" content="' + SITE + "/" + (snap.__card || "brand/og-card.png") + '">\n' +
    '<meta name="twitter:card" content="summary_large_image">\n' +
    '<meta name="twitter:title" content="' + esc(a.n) + '">\n' +
    '<meta name="twitter:description" content="' + esc(desc) + '">';

  let html = tpl;
  // swap the template's own head tags for this animal's
  html = html.replace(
    /<title>[\s\S]*?<meta name="twitter:card"[^>]*>/,
    head,
  );
  // This page sits in p/, so relative assets resolve one level up. A <base>
  // does that for every URL at once; rewriting src="..." with a regex also
  // rewrites the same characters inside the page's JavaScript.
  html = html.replace('<meta charset="utf-8">', '<meta charset="utf-8">\n<base href="../">');
  // inline the payload so the page needs no query string and no fetch
  html = html.replace(
    "var payload = location.hash ? location.hash.slice(1) : \"\";",
    "var payload = " + JSON.stringify(snap.__payload) + ";",
  );
  return html;
}

(async () => {
  const data = JSON.parse(fs.readFileSync(path.join(ROOT, "data.json"), "utf8"));
  // "Active" means usable for breeding: living, or semen on hand. The
  // workbook's Breeding Status column spells it three different ways
  // ("Active", "Active Breeding Bull", "Active Breeding Female"), so
  // matching that string drops animals. Match what the app itself calls
  // active instead.
  let actives = data.animals.filter((r) => r.n && (r.sem || r.liv));
  if (LIMIT > 0) actives = actives.slice(0, LIMIT);
  console.log("active animals to build:", actives.length);

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));

  // The brand lives on Skyler's device, so these build-time pages read it
  // from brand/brand.json. Without that file they come out unbranded.
  let seedBrand = null;
  const brandFile = path.join(ROOT, "brand", "brand.json");
  if (fs.existsSync(brandFile)) seedBrand = JSON.parse(fs.readFileSync(brandFile, "utf8"));
  else console.log("note: brand/brand.json missing — pages will be unbranded");

  await page.addInitScript((bs) => {
    localStorage.setItem("lb_tour_v1", "done");
    if (bs) localStorage.setItem("linebred:brand", JSON.stringify(bs));
    window.__lbShareOut = null;
  }, seedBrand);
  await page.goto(BASE + "/index.html");
  await page.waitForTimeout(10000);
  const skip = page.locator("text=Skip").first();
  if (await skip.count()) {
    await skip.click().catch(() => {});
    await page.waitForTimeout(500);
  }

  const brand = await page.evaluate(() => window.lbBrand.read());
  console.log("brand:", brand.name, "| logo:", brand.logo ? "yes" : "no");

  // park on the Animal screen once
  const btns = page.locator("button");
  for (let i = 0; i < (await btns.count()); i++) {
    const t = (await btns.nth(i).innerText().catch(() => "")).trim();
    if (t === "Animals") { await btns.nth(i).click(); break; }
  }
  await page.waitForTimeout(1200);
  for (let i = 0; i < (await btns.count()); i++) {
    const t = (await btns.nth(i).innerText().catch(() => "")).trim();
    if (t === "Animal") { await btns.nth(i).click(); break; }
  }
  await page.waitForTimeout(1500);

  await page.evaluate(() => {
    navigator.share = undefined;
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: (t) => { window.__lbShareOut = t; return Promise.resolve(); } },
      configurable: true,
    });
  });

  const card = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  const brandLogo = (seedBrand && seedBrand.logo) || "";
  const tpl = fs.readFileSync(path.join(ROOT, "share.html"), "utf8");
  fs.mkdirSync(OUT, { recursive: true });

  const index = [];
  const failed = [];
  const search = page.locator("input.search-input").first();

  for (let i = 0; i < actives.length; i++) {
    const rec = actives[i];
    const id = String(rec.r || "").trim() || rec.n.replace(/[^A-Za-z0-9]+/g, "-").toUpperCase();
    try {
      await page.evaluate(() => { window.__lbShareOut = null; });
      await search.fill(rec.n);
      await search.press("Enter");
      await page.waitForFunction(
        (nm) => {
          const el = document.querySelector(".pl-card .pl-name");
          return el && el.textContent.trim().replace(/ \(stub\)$/, "") === nm;
        },
        rec.n,
        { timeout: 25000 },
      );
      await page.locator(".pl-act-share").first().click();
      await page.waitForFunction(() => window.__lbShareOut !== null, null, { timeout: 25000 });
      const txt = await page.evaluate(() => window.__lbShareOut);
      const url = txt.split("\n").pop().trim();
      const payload = url.slice(url.indexOf("#") + 1);

      const kind = payload.charAt(0);
      const raw = Buffer.from(payload.slice(1).replace(/-/g, "+").replace(/_/g, "/"), "base64");
      const snap = JSON.parse(kind === "z" ? zlib.gunzipSync(raw).toString("utf8") : raw.toString("utf8"));
      if (!snap || !snap.a || snap.a.n !== rec.n) throw new Error("payload is for " + (snap && snap.a && snap.a.n));

      // the logo travels as a file for these pages, not inside every payload
      const logo = snap.b && snap.b.l;
      if (logo) { snap.b.l = ""; snap.b.lu = "brand/share-logo.png"; }
      const re = zlib.gzipSync(Buffer.from(JSON.stringify(snap)), { level: 9 });
      snap.__payload = "z" + re.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

      // A card of dashes tells a buyer nothing, so animals with no recorded
      // pedigree keep the generic one.
      if (snap.ped !== false) {
        const cardSnap = JSON.parse(JSON.stringify(snap));
        cardSnap.b.logo = brandLogo;
        await card.evaluate((d) => { window.__CARD = null; }, null).catch(() => {});
        await card.goto("file://" + path.join(ROOT, "tools", "card.html"));
        await card.evaluate((d) => window.fill(d), cardSnap);
        await card.waitForTimeout(120);
        fs.mkdirSync(path.join(ROOT, "card"), { recursive: true });
        await card.screenshot({ path: path.join(ROOT, "card", id + ".png") });
        snap.__card = "card/" + id + ".png";
      }
      fs.writeFileSync(path.join(OUT, id + ".html"), pageFor(tpl, snap, brand));
      index.push({ id, n: rec.n, r: rec.r || "" });
      if (i === 0 && logo) {
        const m = /^data:image\/\w+;base64,(.*)$/.exec(logo);
        if (m) {
          fs.mkdirSync(path.join(ROOT, "brand"), { recursive: true });
          fs.writeFileSync(path.join(ROOT, "brand", "share-logo.png"), Buffer.from(m[1], "base64"));
        }
      }
    } catch (e) {
      failed.push({ name: rec.n, why: String(e.message || e).slice(0, 120) });
    }
    if ((i + 1) % 20 === 0 || i === actives.length - 1)
      console.log("  " + (i + 1) + "/" + actives.length + "  ok " + index.length + "  failed " + failed.length);
  }

  fs.writeFileSync(path.join(OUT, "index.json"), JSON.stringify({
    generated: new Date().toISOString().slice(0, 10),
    ids: index.map((x) => x.id),
  }));

  console.log("\nbuilt " + index.length + " pages into p/");
  if (failed.length) {
    console.log("failed " + failed.length + ":");
    failed.slice(0, 10).forEach((f) => console.log("   " + f.name + " — " + f.why));
  }
  if (pageErrors.length) console.log("page errors:", pageErrors.slice(0, 3));
  await browser.close();
})();
