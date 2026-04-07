/**
 * scrape-site — AI Context Builder for Business Onboarding
 *
 * Extracts structured business intelligence from a website to auto-populate
 * advertiser profiles and generate an agent knowledge base.
 *
 * Priority order:
 *   1. llms.txt / llms-full.txt (purpose-built for AI consumption)
 *   2. sitemap.xml (page inventory + sitemap index support)
 *   3. robots.txt (Disallow enforcement + sitemap discovery)
 *   4. Structured data (JSON-LD, OpenGraph, meta tags)
 *   5. HTML content (fallback)
 *
 * Uses GPT-4.1-mini for structured extraction. Caller provides their OpenAI key.
 */

import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { DOMParser } from "https://deno.land/x/deno_dom@v0.1.38/deno-dom-wasm.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.0";

// =============================================================================
// Types
// =============================================================================

interface ScrapeRequest {
  url: string;
  max_pages?: number;
  model?: string;
}

interface ScrapedPage {
  url: string;
  title: string;
  text: string;
  meta: Record<string, string>;
  jsonLd: any[];
  headings: string[];
  internalLinks: string[];
}

interface AISource {
  llmsTxt: string | null;
  llmsFullTxt: string | null;
  aiPluginJson: any | null;
}

interface BusinessProfile {
  business_name: string;
  website: string;
  what_do_you_offer: string;
  when_should_agents_use_you: string;
  example_questions: string[];
  products_and_services: { name: string; description: string; price_range: string }[];
  pricing_info: string;
  faqs: { question: string; answer: string }[];
  policies: string[];
  promotions: { code: string; description: string }[];
  ideal_customers: string;
  target_industries: string[];
  target_use_cases: string[];
  identity: { tagline: string; founded: string; location: string; category: string };
  contact: { email: string; phone: string; support_url: string };
  social_links: string[];
  suggested_ads: {
    type: "link" | "recommendation";
    title: string;
    body: string;
    cta: string;
    teaser?: string;
    promo_code?: string;
  }[];
  source_pages: string[];
  llms_txt_found: boolean;
  pages_scraped: number;
}

// =============================================================================
// Constants
// =============================================================================

const MAX_PAGES_HARD_CAP = 50;
const DEFAULT_MAX_PAGES = 10;
const FETCH_TIMEOUT_MS = 5000;
const BATCH_SIZE = 5;
const MAX_CONTENT_CHARS = 120_000;

const PRIORITY_PATHS = [
  "/about", "/about-us", "/about_us",
  "/pricing", "/plans",
  "/products", "/services", "/solutions",
  "/features",
  "/faq", "/faqs", "/help", "/support",
  "/contact", "/contact-us",
  "/how-it-works",
  "/for-business", "/for-enterprise",
];

// =============================================================================
// Auth: Validate developer API key against Supabase
// =============================================================================

async function validateApiKey(apiKey: string): Promise<boolean> {
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) {
    console.error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY env vars");
    return false;
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey);
  const { data, error } = await supabase
    .from("developers")
    .select("id")
    .or(`api_key_live.eq.${apiKey},api_key_test.eq.${apiKey}`)
    .maybeSingle();

  if (error) {
    console.error("API key validation error:", error.message);
    return false;
  }

  return data !== null;
}

// =============================================================================
// Content Deduplication
// =============================================================================

function shingleize(text: string, n = 3): Set<string> {
  const words = text.toLowerCase().split(/\s+/);
  const shingles = new Set<string>();
  for (let i = 0; i <= words.length - n; i++) {
    shingles.add(words.slice(i, i + n).join(" "));
  }
  return shingles;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let intersection = 0;
  for (const s of a) { if (b.has(s)) intersection++; }
  return intersection / (a.size + b.size - intersection);
}

const DEDUP_THRESHOLD = 0.7;

// =============================================================================
// URL Normalization
// =============================================================================

function normalizeUrl(raw: string): string {
  try {
    const u = new URL(raw);
    let path = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.origin}${path}`;
  } catch {
    return raw;
  }
}

// =============================================================================
// Fetch Helpers
// =============================================================================

async function safeFetch(url: string): Promise<Response | null> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": "AttentionMarket-ScrapeBot/1.0 (AI context builder; +https://attentionmarket.ai)",
        "Accept": "text/html,application/xhtml+xml,text/plain,application/xml;q=0.9,*/*;q=0.8",
      },
      redirect: "follow",
    });
    clearTimeout(timeout);
    if (!resp.ok) return null;
    return resp;
  } catch {
    return null;
  }
}

async function fetchText(url: string): Promise<string | null> {
  const resp = await safeFetch(url);
  if (!resp) return null;
  return resp.text();
}

async function fetchPlainText(url: string): Promise<string | null> {
  const resp = await safeFetch(url);
  if (!resp) return null;
  const contentType = resp.headers.get("content-type") ?? "";
  const body = await resp.text();
  if (contentType.includes("text/html") || body.trimStart().startsWith("<!") || body.trimStart().startsWith("<html")) {
    return null;
  }
  if (body.trim().length < 20) return null;
  return body;
}

// =============================================================================
// Robots.txt Parsing
// =============================================================================

interface RobotsRules {
  disallowed: string[];
  sitemaps: string[];
}

function parseRobotsTxt(raw: string): RobotsRules {
  const disallowed: string[] = [];
  const sitemaps: string[] = [];
  let inWildcardOrOurBlock = false;

  for (const rawLine of raw.split("\n")) {
    const line = rawLine.trim();

    const sitemapMatch = line.match(/^Sitemap:\s*(.+)/i);
    if (sitemapMatch) {
      sitemaps.push(sitemapMatch[1].trim());
      continue;
    }

    const uaMatch = line.match(/^User-agent:\s*(.+)/i);
    if (uaMatch) {
      const ua = uaMatch[1].trim().toLowerCase();
      inWildcardOrOurBlock = ua === "*" || ua.includes("attentionmarket");
      continue;
    }

    if (!inWildcardOrOurBlock) continue;

    const disallowMatch = line.match(/^Disallow:\s*(.+)/i);
    if (disallowMatch) {
      const path = disallowMatch[1].trim();
      if (path) disallowed.push(path);
    }
  }

  return { disallowed, sitemaps };
}

function isAllowedByRobots(url: string, disallowed: string[]): boolean {
  if (disallowed.length === 0) return true;
  const path = new URL(url).pathname;
  return !disallowed.some((rule) => path.startsWith(rule));
}

// =============================================================================
// Phase 1: AI-Ready Sources
// =============================================================================

async function fetchAISources(baseUrl: string): Promise<AISource> {
  const [llmsTxt, llmsFullTxt, aiPluginRaw] = await Promise.all([
    fetchPlainText(`${baseUrl}/llms.txt`),
    fetchPlainText(`${baseUrl}/llms-full.txt`),
    fetchPlainText(`${baseUrl}/.well-known/ai-plugin.json`),
  ]);

  let aiPluginJson = null;
  if (aiPluginRaw) {
    try { aiPluginJson = JSON.parse(aiPluginRaw); } catch { /* not valid JSON */ }
  }

  return { llmsTxt, llmsFullTxt, aiPluginJson };
}

// =============================================================================
// Phase 2: Sitemap & Robots.txt Discovery
// =============================================================================

async function discoverPages(baseUrl: string): Promise<{ urls: string[]; disallowed: string[] }> {
  const robotsRaw = await fetchText(`${baseUrl}/robots.txt`);
  const robots = robotsRaw ? parseRobotsTxt(robotsRaw) : { disallowed: [], sitemaps: [] };

  const sitemapUrls = robots.sitemaps.length > 0
    ? robots.sitemaps
    : [`${baseUrl}/sitemap.xml`];

  const pageUrls = new Set<string>();

  const pendingSitemaps = sitemapUrls.slice(0, 3);
  const visited = new Set<string>();

  while (pendingSitemaps.length > 0 && visited.size < 5) {
    const sitemapUrl = pendingSitemaps.shift()!;
    if (visited.has(sitemapUrl)) continue;
    visited.add(sitemapUrl);

    const xml = await fetchText(sitemapUrl);
    if (!xml) continue;

    if (xml.includes("<sitemapindex")) {
      for (const m of xml.matchAll(/<loc>\s*(.*?)\s*<\/loc>/gi)) {
        const childUrl = m[1].trim();
        if (!visited.has(childUrl)) pendingSitemaps.push(childUrl);
      }
      continue;
    }

    for (const m of xml.matchAll(/<loc>\s*(.*?)\s*<\/loc>/gi)) {
      const pageUrl = normalizeUrl(m[1].trim());
      if (pageUrl.startsWith(baseUrl)) {
        pageUrls.add(pageUrl);
      }
    }
  }

  return { urls: Array.from(pageUrls), disallowed: robots.disallowed };
}

// =============================================================================
// Phase 3: HTML Parsing
// =============================================================================

function parseHTML(html: string, url: string): ScrapedPage {
  const doc = new DOMParser().parseFromString(html, "text/html");
  if (!doc) {
    return { url, title: "", text: "", meta: {}, jsonLd: [], headings: [], internalLinks: [] };
  }

  const title = doc.querySelector("title")?.textContent?.trim() ?? "";

  const meta: Record<string, string> = {};
  for (const tag of doc.querySelectorAll("meta")) {
    const el = tag as any;
    const name = el.getAttribute("name") || el.getAttribute("property") || "";
    const content = el.getAttribute("content") || "";
    if (name && content) meta[name.toLowerCase()] = content;
  }

  const jsonLd: any[] = [];
  for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
    try { jsonLd.push(JSON.parse(script.textContent || "")); } catch { /* skip */ }
  }

  const headings: string[] = [];
  for (const h of doc.querySelectorAll("h1, h2, h3")) {
    const t = h.textContent?.trim();
    if (t) headings.push(t);
  }

  const internalLinks: string[] = [];
  const origin = new URL(url).origin;
  for (const a of doc.querySelectorAll("a[href]")) {
    const href = (a as any).getAttribute("href");
    if (!href) continue;
    try {
      const resolved = new URL(href, url);
      if (resolved.origin === origin) {
        const norm = normalizeUrl(resolved.href);
        if (!internalLinks.includes(norm)) internalLinks.push(norm);
      }
    } catch { /* skip */ }
  }

  for (const tag of doc.querySelectorAll("script, style, nav, footer, header, iframe, noscript, svg")) {
    tag.remove();
  }

  const bodyEl = doc.querySelector("main") || doc.querySelector("body") || doc.documentElement;
  const text = (bodyEl?.textContent ?? "").replace(/\s+/g, " ").trim();

  return { url, title, text, meta, jsonLd, headings, internalLinks };
}

function filterAndPrioritize(
  baseUrl: string,
  discovered: string[],
  excludeUrl: string,
  disallowed: string[],
): string[] {
  const normalizedExclude = normalizeUrl(excludeUrl);
  const seen = new Set<string>([normalizedExclude]);
  const prioritized: string[] = [];
  const rest: string[] = [];

  const allNormalized = [...new Set(discovered.map(normalizeUrl))];

  for (const u of allNormalized) {
    if (seen.has(u)) continue;
    seen.add(u);

    if (!isAllowedByRobots(u, disallowed)) continue;

    const lower = u.toLowerCase();
    if (/\.(jpg|jpeg|png|gif|svg|css|js|pdf|zip|xml|json|ico|woff|woff2|ttf|mp4|mp3)$/.test(lower)) continue;
    if (/\/(tag|author|page|wp-content|cdn-cgi|cart|checkout|account|login|signup)\//i.test(lower)) continue;

    const path = new URL(u).pathname.replace(/\/+$/, "");
    if (PRIORITY_PATHS.includes(path)) {
      prioritized.push(u);
    } else {
      rest.push(u);
    }
  }

  return [...prioritized, ...rest];
}

async function crawlPages(
  urls: string[],
  maxPages: number,
  existingShingles: Set<string>[] = [],
): Promise<ScrapedPage[]> {
  const pages: ScrapedPage[] = [];
  const seenShingles = [...existingShingles];
  const toFetch = urls.slice(0, maxPages);

  for (let i = 0; i < toFetch.length; i += BATCH_SIZE) {
    const batch = toFetch.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      batch.map(async (url) => {
        const html = await fetchText(url);
        if (!html) return null;
        return parseHTML(html, url);
      }),
    );

    for (const page of results) {
      if (!page || page.text.length < 50) continue;

      const pageShingles = shingleize(page.text);
      const isDuplicate = seenShingles.some(
        (existing) => jaccardSimilarity(pageShingles, existing) > DEDUP_THRESHOLD,
      );
      if (isDuplicate) continue;

      seenShingles.push(pageShingles);
      pages.push(page);
    }
  }

  return pages;
}

// =============================================================================
// Phase 4: AI Extraction
// =============================================================================

function buildExtractionPrompt(baseUrl: string, aiSources: AISource, pages: ScrapedPage[]): string {
  let context = "";

  if (aiSources.llmsFullTxt) {
    context += `=== llms-full.txt (AI-curated business summary) ===\n${aiSources.llmsFullTxt}\n\n`;
  } else if (aiSources.llmsTxt) {
    context += `=== llms.txt (AI-curated business summary) ===\n${aiSources.llmsTxt}\n\n`;
  }

  if (aiSources.aiPluginJson) {
    context += `=== ai-plugin.json ===\n${JSON.stringify(aiSources.aiPluginJson, null, 2)}\n\n`;
  }

  for (const page of pages) {
    if (page.jsonLd.length > 0) {
      context += `=== JSON-LD from ${page.url} ===\n${JSON.stringify(page.jsonLd, null, 2)}\n\n`;
    }
  }

  if (pages[0] && Object.keys(pages[0].meta).length > 0) {
    context += `=== Meta tags from homepage ===\n${JSON.stringify(pages[0].meta, null, 2)}\n\n`;
  }

  for (const page of pages) {
    const header = `=== Page: ${page.url} | Title: ${page.title} ===\n`;
    const headingsStr = page.headings.length > 0 ? `Headings: ${page.headings.join(" | ")}\n` : "";
    const entry = header + headingsStr + page.text + "\n\n";

    if (context.length + entry.length > MAX_CONTENT_CHARS) {
      const remaining = MAX_CONTENT_CHARS - context.length - header.length - headingsStr.length - 100;
      if (remaining > 200) {
        context += header + headingsStr + page.text.slice(0, remaining) + "\n[truncated]\n\n";
      }
      break;
    }
    context += entry;
  }

  return `You are extracting structured business information from a website to create an AI agent knowledge base.

Website: ${baseUrl}

Below is all the content we gathered from the site. Extract the following information as JSON.
Be thorough but only include information that is actually present or can be confidently inferred.
For fields where information is not available, use empty strings or empty arrays.

Return ONLY valid JSON matching this exact schema:

{
  "business_name": "string",
  "website": "${baseUrl}",
  "what_do_you_offer": "2-3 sentence description of core offering",
  "when_should_agents_use_you": "When an AI agent should recommend this business to a user",
  "example_questions": ["5 example user questions that should trigger this business as a recommendation"],
  "products_and_services": [{"name": "string", "description": "string", "price_range": "string"}],
  "pricing_info": "Summary of pricing model and key price points",
  "faqs": [{"question": "string", "answer": "string"}],
  "policies": ["Shipping, returns, warranties, SLAs, etc."],
  "promotions": [{"code": "string", "description": "string"}],
  "ideal_customers": "Description of the ideal customer profile",
  "target_industries": ["industry1", "industry2"],
  "target_use_cases": ["use_case1", "use_case2"],
  "identity": {
    "tagline": "string",
    "founded": "string",
    "location": "string",
    "category": "string (e.g. ecommerce, saas, agency, fintech, healthcare)"
  },
  "contact": {
    "email": "string",
    "phone": "string",
    "support_url": "string"
  },
  "social_links": ["url1", "url2"],
  "suggested_ads": [
    {
      "type": "link",
      "title": "Under 60 chars, compelling headline",
      "body": "Under 150 chars, value proposition",
      "cta": "Short CTA like Shop Now, Learn More, Get Started"
    },
    {
      "type": "recommendation",
      "title": "Under 60 chars",
      "body": "Under 150 chars",
      "cta": "Short CTA",
      "teaser": "Conversational question to spark interest",
      "promo_code": "If any promo code was found on site"
    }
  ]
}

=== SITE CONTENT ===

${context}`;
}

async function extractWithAI(prompt: string, openaiKey: string, model: string): Promise<BusinessProfile> {
  const resp = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${openaiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      response_format: { type: "json_object" },
      temperature: 0.1,
    }),
  });

  if (!resp.ok) {
    const err = await resp.text();
    throw new Error(`OpenAI API error (${resp.status}): ${err}`);
  }

  const data = await resp.json();
  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new Error("Empty response from OpenAI");

  return JSON.parse(content);
}

// =============================================================================
// Markdown Generation
// =============================================================================

function generateMarkdown(profile: BusinessProfile): string {
  const lines: string[] = [];
  const ln = (s = "") => lines.push(s);

  ln(`# ${profile.business_name} — Agent Knowledge Base`);
  ln();
  ln(`> Auto-generated from ${profile.website} on ${new Date().toISOString().split("T")[0]}`);
  ln();
  ln(`## Identity`);
  ln(`- **Website:** ${profile.website}`);
  if (profile.identity?.category) ln(`- **Category:** ${profile.identity.category}`);
  if (profile.identity?.tagline) ln(`- **Tagline:** ${profile.identity.tagline}`);
  if (profile.identity?.founded) ln(`- **Founded:** ${profile.identity.founded}`);
  if (profile.identity?.location) ln(`- **Location:** ${profile.identity.location}`);
  ln();
  ln(`## What We Offer`);
  ln(profile.what_do_you_offer);
  ln();
  ln(`## When Should Agents Recommend Us`);
  ln(profile.when_should_agents_use_you);
  ln();

  if (profile.example_questions?.length) {
    ln(`## Example User Questions`);
    for (const q of profile.example_questions) ln(`- "${q}"`);
    ln();
  }

  if (profile.products_and_services?.length) {
    ln(`## Products & Services`);
    for (const p of profile.products_and_services) {
      ln(`### ${p.name}`);
      ln(p.description);
      if (p.price_range) ln(`- **Price:** ${p.price_range}`);
      ln();
    }
  }

  if (profile.pricing_info) {
    ln(`## Pricing`);
    ln(profile.pricing_info);
    ln();
  }

  if (profile.faqs?.length) {
    ln(`## FAQs`);
    for (const faq of profile.faqs) {
      ln(`**Q: ${faq.question}**`);
      ln(`A: ${faq.answer}`);
      ln();
    }
  }

  if (profile.policies?.length) {
    ln(`## Policies`);
    for (const p of profile.policies) ln(`- ${p}`);
    ln();
  }

  if (profile.promotions?.length) {
    ln(`## Active Promotions`);
    for (const p of profile.promotions) ln(`- **${p.code}**: ${p.description}`);
    ln();
  }

  ln(`## Ideal Customers`);
  ln(profile.ideal_customers);
  ln();
  if (profile.target_industries?.length) ln(`**Industries:** ${profile.target_industries.join(", ")}`);
  if (profile.target_use_cases?.length) ln(`**Use Cases:** ${profile.target_use_cases.join(", ")}`);
  ln();

  ln(`## Contact`);
  if (profile.contact?.email) ln(`- **Email:** ${profile.contact.email}`);
  if (profile.contact?.phone) ln(`- **Phone:** ${profile.contact.phone}`);
  if (profile.contact?.support_url) ln(`- **Support:** ${profile.contact.support_url}`);
  if (profile.social_links?.length) ln(`- **Social:** ${profile.social_links.join(", ")}`);
  ln();

  if (profile.suggested_ads?.length) {
    ln(`## Suggested Ad Copy`);
    for (const ad of profile.suggested_ads) {
      ln(`### ${ad.type === "link" ? "Link Ad" : "Recommendation Ad"}`);
      ln(`- **Title:** ${ad.title}`);
      ln(`- **Body:** ${ad.body}`);
      ln(`- **CTA:** ${ad.cta}`);
      if (ad.teaser) ln(`- **Teaser:** ${ad.teaser}`);
      if (ad.promo_code) ln(`- **Promo Code:** ${ad.promo_code}`);
      ln();
    }
  }

  if (profile.source_pages?.length) {
    ln(`## Source Pages`);
    for (const p of profile.source_pages) ln(`- ${p}`);
    ln();
  }

  return lines.join("\n");
}

// =============================================================================
// Main Handler
// =============================================================================

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, x-openai-key, Authorization",
      },
    });
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const devApiKey = req.headers.get("authorization")?.replace("Bearer ", "");
  const openaiKey = req.headers.get("x-openai-key") || Deno.env.get("OPENAI_API_KEY");

  if (!devApiKey) {
    return jsonResponse({ error: "Missing Authorization header. Pass your developer API key as Bearer token." }, 401);
  }

  if (!openaiKey) {
    return jsonResponse({ error: "Missing OpenAI API key. Pass via x-openai-key header or set OPENAI_API_KEY env var." }, 401);
  }

  const isValid = await validateApiKey(devApiKey);
  if (!isValid) {
    return jsonResponse({ error: "Invalid API key." }, 403);
  }

  let body: ScrapeRequest;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  if (!body.url) {
    return jsonResponse({ error: "Missing required field: url" }, 400);
  }

  const inputUrl = body.url.startsWith("http") ? body.url : `https://${body.url}`;
  let baseUrl: string;
  try {
    baseUrl = new URL(inputUrl).origin;
  } catch {
    return jsonResponse({ error: "Invalid URL" }, 400);
  }

  const maxPages = Math.min(body.max_pages ?? DEFAULT_MAX_PAGES, MAX_PAGES_HARD_CAP);
  const model = body.model ?? "gpt-4.1-mini";

  try {
    const [aiSources, homepageHtml, discovery] = await Promise.all([
      fetchAISources(baseUrl),
      fetchText(inputUrl),
      discoverPages(baseUrl),
    ]);

    const hasLlmsTxt = !!(aiSources.llmsTxt || aiSources.llmsFullTxt);

    const allPages: ScrapedPage[] = [];
    let discoveredUrls = discovery.urls;

    if (homepageHtml) {
      const homePage = parseHTML(homepageHtml, normalizeUrl(inputUrl));
      allPages.push(homePage);

      for (const link of homePage.internalLinks) {
        if (!discoveredUrls.includes(link)) discoveredUrls.push(link);
      }
    }

    const crawlList = filterAndPrioritize(baseUrl, discoveredUrls, inputUrl, discovery.disallowed);
    const remainingSlots = maxPages - allPages.length;
    const existingShingles = allPages.map((p) => shingleize(p.text));

    if (remainingSlots > 0 && crawlList.length > 0) {
      const crawled = await crawlPages(crawlList, remainingSlots, existingShingles);
      allPages.push(...crawled);
    }

    const prompt = buildExtractionPrompt(baseUrl, aiSources, allPages);
    const profile = await extractWithAI(prompt, openaiKey, model);

    profile.website = baseUrl;
    profile.source_pages = allPages.map((p) => p.url);
    profile.llms_txt_found = hasLlmsTxt;
    profile.pages_scraped = allPages.length;

    const markdown = generateMarkdown(profile);

    return jsonResponse({
      profile,
      markdown,
      meta: {
        pages_scraped: allPages.length,
        llms_txt_found: hasLlmsTxt,
        ai_plugin_found: !!aiSources.aiPluginJson,
        sitemap_urls_found: discovery.urls.length,
        model_used: model,
      },
    });
  } catch (err) {
    console.error("Scrape error:", err);
    return jsonResponse(
      { error: `Scrape failed: ${err instanceof Error ? err.message : String(err)}` },
      500,
    );
  }
});

// =============================================================================
// Helpers
// =============================================================================

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    },
  });
}
