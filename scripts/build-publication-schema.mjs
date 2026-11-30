#!/usr/bin/env node
// Regenerates src/data/publications-schema.json from the publication links.
//
// Structured data for citation engines is only useful if it is accurate, so
// titles, journals, dates and author lists are taken from Crossref rather than
// parsed out of the display citations. Run `npm run schema:publications` after
// adding a paper; the result is committed so the build stays offline.
//
// A rerun can only ever add metadata, never lose it. Some papers have publisher
// URLs with no DOI in them, so their DOI has to be found by searching Crossref
// for the title — and that search is not deterministic: its relevance scores
// drift, and a burst of requests can be throttled. Reruns used to silently
// downgrade those papers to a bare name-and-URL node. So the DOI resolved for
// each publication is now read back from the previous build and reused, and a
// publication whose Crossref fetch fails keeps the metadata it already had.

import { readFile, writeFile } from "node:fs/promises";

const SOURCE = new URL("../src/content/pages/publications.json", import.meta.url);
const TARGET = new URL("../src/data/publications-schema.json", import.meta.url);
const MAILTO = "alon.korngreen@biu.ac.il"; // Crossref asks for a contact in the UA

// Patterns that let a DOI be read straight off a publisher URL.
const DOI_FROM_URL = [
  /doi\.org\/(10\.[^\s"?#]+)/,
  /\/doi\/(?:abs|full|pdf)?\/?(10\.[^\s"?#]+)/,
  /frontiersin\.org\/.*?articles\/(10\.\d{4,9}\/[^/\s"?#]+)/,
  /link\.springer\.com\/(?:article|book|chapter)\/(10\.\d{4,9}\/[^/\s"?#]+)/,
  /[?&]id=(10\.\d{4,9}\/[^&\s"#]+)/,
];

// Publishers whose article IDs are the DOI suffix.
const DOI_FROM_PATTERN = [
  { test: /nature\.com\/articles\/([a-z0-9-]+)$/i, doi: (m) => `10.1038/${m[1]}` },
];

function doiFor(url) {
  for (const re of DOI_FROM_URL) {
    const m = url.match(re);
    if (m) return decodeURIComponent(m[1]).replace(/[.,;]+$/, "");
  }
  for (const { test, doi } of DOI_FROM_PATTERN) {
    const m = url.match(test);
    if (m) return doi(m);
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One Crossref call. Returns the message, or null once the attempts run out.
 * Throttling and transient 5xx are retried, since giving up on those is what
 * used to drop a paper's metadata; a 404 is answered straight away.
 */
async function crossref(path, attempts = 3) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const res = await fetch(`https://api.crossref.org${path}`, {
        headers: { "User-Agent": `korngreenlab.org schema builder (mailto:${MAILTO})` },
      });
      if (res.ok) return (await res.json()).message ?? null;
      if (res.status === 404) return null;
      if (attempt === attempts || (res.status !== 429 && res.status < 500)) return null;
      const after = Number(res.headers.get("retry-after"));
      await sleep(Number.isFinite(after) && after > 0 ? after * 1000 : attempt * 1500);
    } catch {
      // A network error rather than an HTTP response.
      if (attempt === attempts) return null;
      await sleep(attempt * 1500);
    }
  }
  return null;
}

/** Ask Crossref to identify a paper we only have a publisher URL for. */
async function findDoiByTitle(citation) {
  const title = citation
    .replace(/^.*?\(\d{4}\)\.?\s*/, "")     // drop the author/year prefix
    .split(/\.\s+[A-Z][a-z]*\.?\s/)[0]      // stop before the journal abbreviation
    .slice(0, 220);
  if (title.length < 25) return null;
  const msg = await crossref(`/works?rows=3&select=DOI,title,score&query.bibliographic=${encodeURIComponent(title)}`);
  const hit = msg?.items?.[0];
  if (!hit || hit.score < 60) return null;
  // Only trust it if the returned title really is the one we asked about.
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const got = norm(hit.title?.[0] ?? "");
  const want = norm(title);
  const overlap = want.split(" ").filter((w) => w.length > 4 && got.includes(w)).length;
  return overlap >= 4 ? hit.DOI : null;
}

function articleNode(work, url, doi, fallbackName) {
  const authors = (work?.author ?? []).map((a) => {
    const name = [a.given, a.family].filter(Boolean).join(" ").trim();
    const node = { "@type": "Person", name: name || a.name || "" };
    if (a.ORCID) node.identifier = a.ORCID.replace(/^https?:\/\/orcid\.org\//, "");
    return node;
  });
  const parts = work?.["published-print"]?.["date-parts"]?.[0] ?? work?.["published-online"]?.["date-parts"]?.[0] ?? work?.issued?.["date-parts"]?.[0];
  const node = {
    "@type": work?.type === "book" ? "Book" : "ScholarlyArticle",
    name: work?.title?.[0] ?? fallbackName,
    url,
  };
  if (doi) {
    node["@id"] = `https://doi.org/${doi}`;
    node.identifier = [{ "@type": "PropertyValue", propertyID: "DOI", value: doi }];
    node.sameAs = `https://doi.org/${doi}`;
  }
  if (authors.length) node.author = authors;
  if (parts?.[0]) node.datePublished = parts.slice(0, 3).map((n, i) => (i ? String(n).padStart(2, "0") : String(n))).join("-");
  const journal = work?.["container-title"]?.[0];
  if (journal) node.isPartOf = { "@type": "Periodical", name: journal };
  if (work?.volume) node.volumeNumber = work.volume;
  if (work?.page) node.pagination = work.page;
  if (work?.publisher) node.publisher = { "@type": "Organization", name: work.publisher };
  return node;
}

/**
 * What the last build worked out, keyed by the URL each node was built from.
 * A node carries an `@id` only when it was built from a real Crossref record,
 * so that is what marks one as verified rather than a bare fallback.
 */
async function previousBuild() {
  let nodes;
  try {
    nodes = JSON.parse(await readFile(TARGET, "utf8"));
  } catch {
    return new Map(); // first run, or the file was deleted on purpose
  }
  if (!Array.isArray(nodes)) return new Map();
  const byUrl = new Map();
  for (const node of nodes) {
    if (!node?.url || !node["@id"]) continue;
    const doi =
      node.identifier?.find((id) => id.propertyID === "DOI")?.value ??
      String(node["@id"]).replace(/^https?:\/\/doi\.org\//, "");
    if (doi) byUrl.set(node.url, { doi, node });
  }
  return byUrl;
}

const page = JSON.parse(await readFile(SOURCE, "utf8"));
const citations = new Set(page.textLines);
// Publication links only: skip the profile and social links that share the file.
const links = page.links.filter((l) => citations.has(l.text) && !/facebook|plus\.google|flickr|scholar\.google/.test(l.href));

const previous = await previousBuild();
const nodes = [];
const tally = { fresh: 0, kept: 0, missing: 0 };

for (const link of links) {
  const known = previous.get(link.href);
  // Read the DOI off the URL, else reuse the one the last build resolved, else
  // ask Crossref to identify the paper by title. Reusing it keeps the lookup
  // out of the hands of a search whose answer varies between runs.
  let doi = doiFor(link.href) ?? known?.doi ?? null;
  if (!doi) doi = await findDoiByTitle(link.text);

  const work = doi ? await crossref(`/works/${encodeURIComponent(doi)}`) : null;

  let mark;
  if (work) {
    nodes.push(articleNode(work, link.href, doi, link.text));
    tally.fresh += 1;
    mark = "✓";
  } else if (known) {
    // Crossref did not answer for a paper we already hold good metadata for.
    nodes.push(known.node);
    tally.kept += 1;
    mark = "↻";
  } else {
    nodes.push(articleNode(null, link.href, null, link.text));
    tally.missing += 1;
    mark = "·";
  }

  process.stdout.write(`  ${mark} ${(doi ?? "no DOI").padEnd(34)} ${link.text.slice(0, 52)}\n`);
  await sleep(200); // stay inside Crossref's polite rate limit
}

await writeFile(TARGET, JSON.stringify(nodes, null, 2) + "\n");
const verified = tally.fresh + tally.kept;
const kept = tally.kept ? `, ${tally.kept} of them reused (↻)` : "";
const missing = tally.missing ? `, ${tally.missing} left unverified` : "";
console.log(
  `\n${nodes.length} publications, ${verified} with verified Crossref metadata` +
    `${kept}${missing} -> src/data/publications-schema.json`,
);
if (tally.kept) {
  console.log("  ↻ Crossref did not answer; the committed metadata was kept as-is.");
}
