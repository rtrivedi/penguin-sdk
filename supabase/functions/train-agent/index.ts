/**
 * AttentionMarket API - POST /v1/train-agent
 *
 * Analyzes a business website to build a structured knowledge model.
 * Two-pass approach: fetches homepage via Jina Reader, discovers key subpages,
 * fetches those in parallel, then sends all content to GPT-4o-mini for extraction.
 *
 * No auth required — this is the onboarding entry point (user has no account yet).
 *
 * Deploy: supabase functions deploy train-agent --no-verify-jwt
 * Call: POST https://peruwnbrqkvmrldhpoom.supabase.co/functions/v1/train-agent
 */ import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
import { checkRateLimit } from '../_shared/rate-limit.ts';
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type'
};
/** Keywords that indicate high-value subpages for business knowledge */ const PRIORITY_KEYWORDS = [
  'pricing',
  'price',
  'plans',
  'packages',
  'faq',
  'frequently-asked',
  'questions',
  'about',
  'about-us',
  'who-we-are',
  'our-story',
  'services',
  'what-we-do',
  'offerings',
  'features',
  'how-it-works',
  'product',
  'contact',
  'get-in-touch',
  'shipping',
  'delivery',
  'returns',
  'return-policy',
  'refund',
  'support',
  'help',
  'policy',
  'policies',
  'terms',
  'guarantee',
  'warranty'
];
const MAX_SUBPAGES = 8;
const MAX_CONTENT_WORDS = 12000; // Total across all pages (~16K tokens)
const MAX_PAGE_CHARS = 50_000; // Cap per Jina response (~12K words)
const JINA_TIMEOUT_MS = 10_000;
const OPENAI_TIMEOUT_MS = 30_000;
const OVERALL_TIMEOUT_MS = 55_000; // Must finish before Supabase kills us (60s free, 150s paid)
// Rate limit: 5 requests per minute per IP (uses shared DB-backed rate limiter)
const RATE_LIMIT_CONFIG = {
  windowMs: 60_000,
  maxRequests: 5
};
// ===== Helpers =====
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json'
    }
  });
}
// ===== Jina Reader =====
async function fetchPageViaJina(url) {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(()=>controller.abort(), JINA_TIMEOUT_MS);
    const res = await fetch(`https://r.jina.ai/${url}`, {
      headers: {
        'Accept': 'text/markdown'
      },
      signal: controller.signal
    });
    clearTimeout(timeout);
    if (!res.ok) {
      console.warn(`[train-agent] Jina returned ${res.status} for ${url}`);
      return null;
    }
    // Read with size limit — don't load 5MB pages into memory
    const text = await res.text();
    if (text.length > MAX_PAGE_CHARS) {
      return text.slice(0, MAX_PAGE_CHARS) + '\n\n[Page truncated — content too long]';
    }
    return text;
  } catch (err) {
    console.warn(`[train-agent] Jina fetch failed for ${url}:`, String(err));
    return null;
  }
}
// ===== Link extraction =====
function extractKeyLinks(markdown, baseUrl) {
  const base = new URL(baseUrl);
  const hostname = base.hostname;
  // Find all markdown links [text](url) and bare URLs
  const linkRegex = /\[([^\]]*)\]\(([^)]+)\)|https?:\/\/[^\s)>"]+/g;
  const seen = new Set();
  const scored = [];
  let match;
  while((match = linkRegex.exec(markdown)) !== null){
    const rawUrl = match[2] || match[0];
    let fullUrl;
    try {
      fullUrl = new URL(rawUrl, baseUrl).href;
    } catch  {
      continue;
    }
    let parsed;
    try {
      parsed = new URL(fullUrl);
    } catch  {
      continue;
    }
    // Same domain only
    if (parsed.hostname !== hostname) continue;
    // Skip anchors, assets, and the homepage itself
    const path = parsed.pathname.replace(/\/$/, '');
    if (!path || path === base.pathname.replace(/\/$/, '')) continue;
    if (/\.(png|jpg|jpeg|gif|svg|css|js|ico|pdf|zip|mp4|webp|woff2?|ttf|eot)$/i.test(path)) continue;
    // Strip query/hash for dedup
    const normalized = parsed.origin + path;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    // Score by keyword priority
    const pathLower = path.toLowerCase();
    let score = 0;
    for(let i = 0; i < PRIORITY_KEYWORDS.length; i++){
      if (pathLower.includes(PRIORITY_KEYWORDS[i])) {
        score = PRIORITY_KEYWORDS.length - i;
        break;
      }
    }
    // Boost short paths (top-level pages like /pricing are more valuable)
    const depth = path.split('/').filter(Boolean).length;
    if (depth === 1) score += 5;
    else if (depth === 2) score += 2;
    if (score > 0) {
      scored.push({
        url: normalized,
        score
      });
    }
  }
  scored.sort((a, b)=>b.score - a.score);
  return scored.slice(0, MAX_SUBPAGES).map((s)=>s.url);
}
// ===== Content truncation =====
function truncateContent(pages) {
  // Simple word-count estimation: split once on whitespace
  function wordCount(s) {
    // Fast estimate without creating a huge array
    let count = 0;
    let inWord = false;
    for(let i = 0; i < s.length; i++){
      const isSpace = s[i] === ' ' || s[i] === '\n' || s[i] === '\t' || s[i] === '\r';
      if (!isSpace && !inWord) {
        count++;
        inWord = true;
      } else if (isSpace) {
        inWord = false;
      }
    }
    return count;
  }
  const totalWords = pages.reduce((sum, p)=>sum + wordCount(p.content), 0);
  if (totalWords <= MAX_CONTENT_WORDS) {
    return pages.map((p)=>`## ${p.label}\n${p.content}`).join('\n\n');
  }
  // Allocate budget: homepage gets 40%, rest split evenly
  const homepageBudget = Math.floor(MAX_CONTENT_WORDS * 0.4);
  const subpageBudget = pages.length > 1 ? Math.floor(MAX_CONTENT_WORDS * 0.6 / (pages.length - 1)) : 0;
  return pages.map((p, i)=>{
    const budget = i === 0 ? homepageBudget : subpageBudget;
    const wc = wordCount(p.content);
    if (wc <= budget) {
      return `## ${p.label}\n${p.content}`;
    }
    // Truncate by character estimate (avg 5 chars/word + space)
    const charLimit = budget * 6;
    return `## ${p.label}\n${p.content.slice(0, charLimit)}\n\n[Content truncated]`;
  }).join('\n\n');
}
function validateAnalysis(raw) {
  const obj = raw;
  // Required string fields — fallback to sensible defaults
  const business_name = typeof obj.business_name === 'string' && obj.business_name ? obj.business_name : 'Unknown Business';
  const category = typeof obj.category === 'string' && obj.category ? obj.category : 'Other';
  const description = typeof obj.description === 'string' ? obj.description : '';
  const pricing = typeof obj.pricing === 'string' ? obj.pricing : null;
  const geography = typeof obj.geography === 'string' ? obj.geography : null;
  // Knowledge array — validate each item
  let knowledge = [];
  if (Array.isArray(obj.knowledge)) {
    knowledge = obj.knowledge.filter((k)=>typeof k === 'object' && k !== null && typeof k.label === 'string' && typeof k.value === 'string').map((k)=>({
        label: String(k.label),
        value: String(k.value),
        status: k.status === 'gap' ? 'gap' : 'ok'
      }));
  }
  // If LLM returned empty knowledge, create a single gap
  if (knowledge.length === 0) {
    knowledge = [
      {
        label: 'Business Info',
        value: 'Could not extract — add manually',
        status: 'gap'
      }
    ];
  }
  // Sample conversation — validate structure
  let sample_conversation = {
    messages: [
      {
        role: 'user',
        content: 'Tell me about this business.'
      },
      {
        role: 'agent',
        content: `${business_name} — ${description || 'a business we found online.'}`,
        type: 'known'
      },
      {
        role: 'user',
        content: 'Can you give me more details?'
      },
      {
        role: 'agent',
        content: 'I don\'t have additional details yet. The vendor can add more info.',
        type: 'gap'
      }
    ],
    gap_label: 'Missing details mean lost customers.'
  };
  if (typeof obj.sample_conversation === 'object' && obj.sample_conversation !== null) {
    const sc = obj.sample_conversation;
    if (Array.isArray(sc.messages) && sc.messages.length >= 2) {
      sample_conversation = {
        messages: sc.messages.map((m)=>{
          const msg = m;
          return {
            role: typeof msg.role === 'string' ? msg.role : 'user',
            content: typeof msg.content === 'string' ? msg.content : '',
            type: typeof msg.type === 'string' ? msg.type : undefined
          };
        }),
        gap_label: typeof sc.gap_label === 'string' ? sc.gap_label : 'Missing info means lost customers.'
      };
    }
  }
  return {
    business_name,
    category,
    description,
    pricing,
    geography,
    knowledge,
    sample_conversation,
    ideal_customer_suggestion: typeof obj.ideal_customer_suggestion === 'string' ? obj.ideal_customer_suggestion : '',
    not_ideal_suggestion: typeof obj.not_ideal_suggestion === 'string' ? obj.not_ideal_suggestion : ''
  };
}
// ===== OpenAI extraction =====
async function extractKnowledge(content) {
  const openaiKey = Deno.env.get('OPENAI_API_KEY');
  if (!openaiKey) {
    throw new Error('OPENAI_API_KEY not configured');
  }
  const controller = new AbortController();
  const timeout = setTimeout(()=>controller.abort(), OPENAI_TIMEOUT_MS);
  try {
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${openaiKey}`,
        'Content-Type': 'application/json'
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        temperature: 0.3,
        max_tokens: 1500,
        response_format: {
          type: 'json_object'
        },
        messages: [
          {
            role: 'system',
            content: 'You extract structured business knowledge from website content. Always respond with valid JSON.'
          },
          {
            role: 'user',
            content: `You are analyzing a business website to build a knowledge model for an AI sales agent.

The agent will represent this business in AI conversations — answering customer questions, qualifying leads, and recommending their products/services.

Here is the content from their website (multiple pages):

${content}

Extract a JSON object with this exact structure:
{
  "business_name": "string",
  "category": "SaaS | E-Commerce | Home Services | Financial | Healthcare | Education | Restaurant | Real Estate | Other",
  "description": "1-2 sentence summary of what they do",
  "pricing": "extracted pricing summary or null if not found",
  "geography": "where they serve/ship or null if not found",
  "knowledge": [
    { "label": "Topic Name", "value": "specific summary of what was found", "status": "ok" },
    { "label": "Topic Name", "value": "Not found on website", "status": "gap" }
  ],
  "sample_conversation": {
    "messages": [
      { "role": "user", "content": "realistic customer question" },
      { "role": "agent", "content": "good answer using website info", "type": "known" },
      { "role": "user", "content": "follow-up question that hits a gap" },
      { "role": "agent", "content": "honest admission that this info isn't available", "type": "gap" }
    ],
    "gap_label": "one sentence explaining why this gap costs them a customer"
  },
  "ideal_customer_suggestion": "suggested ideal customer based on what you see",
  "not_ideal_suggestion": "who this probably isn't for"
}

Rules for knowledge topics:
- Include 5-8 topics that BUYERS need to make a purchase decision for THIS type of business
- Auto-adapt topics to the business type: a plumber needs "Availability, Warranty, Service Area". A SaaS needs "Integrations, Compliance, API Docs". A restaurant needs "Menu, Hours, Delivery, Reservations"
- "ok" means you found concrete info. Be specific: "$29/mo" not "pricing available"
- "gap" means a reasonable buyer would ask about this but it's missing from the website
- List "ok" items first, then "gap" items

For the sample conversation:
- Make it realistic for someone actually considering buying from this specific business
- The agent should answer the first question well using real info from the website
- The follow-up should hit a real gap — something that would make a buyer hesitate or leave
- Keep it to exactly 4 messages`
          }
        ]
      })
    });
    clearTimeout(timeout);
    if (!response.ok) {
      const errText = await response.text();
      console.error('[train-agent] OpenAI API error:', response.status, errText);
      throw new Error(`OpenAI API error: ${response.status}`);
    }
    const completion = await response.json();
    const raw = JSON.parse(completion.choices[0].message.content);
    return validateAnalysis(raw);
  } catch (err) {
    clearTimeout(timeout);
    throw err;
  }
}
// ===== Main handler =====
serve(async (req)=>{
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  if (req.method !== 'POST') {
    return jsonResponse({
      success: false,
      error: 'Method not allowed'
    }, 405);
  }
  // Overall timeout — abort everything if we're taking too long
  const overallStart = Date.now();
  function checkTimeout() {
    if (Date.now() - overallStart > OVERALL_TIMEOUT_MS) {
      throw new Error('Analysis timed out. The website may be too large or slow to respond.');
    }
  }
  // Rate limit (database-backed, shared with other functions)
  const supabase = createClient(Deno.env.get('SUPABASE_URL'), Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'));
  const rateLimitResponse = await checkRateLimit(req, RATE_LIMIT_CONFIG, supabase);
  if (rateLimitResponse) {
    // Add CORS headers to the rate limit response
    rateLimitResponse.headers.set('Access-Control-Allow-Origin', '*');
    return rateLimitResponse;
  }
  try {
    const body = await req.json();
    const url = body?.url;
    // Validate URL
    if (!url || typeof url !== 'string') {
      return jsonResponse({
        success: false,
        error: 'Missing "url" in request body'
      }, 400);
    }
    // Normalize and validate
    let parsedUrl;
    try {
      // Auto-prepend https:// if missing
      const urlWithScheme = /^https?:\/\//i.test(url) ? url : `https://${url}`;
      parsedUrl = new URL(urlWithScheme);
      if (![
        'http:',
        'https:'
      ].includes(parsedUrl.protocol)) {
        throw new Error('Invalid protocol');
      }
    } catch  {
      return jsonResponse({
        success: false,
        error: 'Invalid URL. Please enter a valid website address.'
      }, 400);
    }
    // Block obviously internal/local URLs
    const host = parsedUrl.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host.startsWith('192.168.') || host.startsWith('10.') || host.startsWith('172.') || host.endsWith('.local')) {
      return jsonResponse({
        success: false,
        error: 'Cannot analyze local/private URLs.'
      }, 400);
    }
    const normalizedUrl = parsedUrl.href;
    console.log(`[train-agent] Starting analysis for: ${normalizedUrl}`);
    // Pass 1: Fetch homepage
    console.log('[train-agent] Pass 1: Fetching homepage...');
    const homepageMarkdown = await fetchPageViaJina(normalizedUrl);
    checkTimeout();
    if (!homepageMarkdown) {
      return jsonResponse({
        success: false,
        error: 'Could not read your website. The site may be blocking automated access, or the URL may be incorrect.'
      }, 422);
    }
    // Pass 2: Discover and fetch subpages
    console.log('[train-agent] Pass 2: Discovering subpages...');
    const keyLinks = extractKeyLinks(homepageMarkdown, normalizedUrl);
    console.log(`[train-agent] Found ${keyLinks.length} key subpages:`, keyLinks);
    const pages = [
      {
        label: 'Homepage',
        content: homepageMarkdown
      }
    ];
    if (keyLinks.length > 0) {
      const subpageResults = await Promise.allSettled(keyLinks.map((link)=>fetchPageViaJina(link)));
      checkTimeout();
      subpageResults.forEach((result, i)=>{
        if (result.status === 'fulfilled' && result.value) {
          const path = new URL(keyLinks[i]).pathname;
          pages.push({
            label: `Page: ${path}`,
            content: result.value
          });
        }
      });
    }
    const pagesAnalyzed = pages.length;
    console.log(`[train-agent] Successfully fetched ${pagesAnalyzed} pages. Extracting knowledge...`);
    // Concatenate and truncate
    const fullContent = truncateContent(pages);
    // Extract structured knowledge via OpenAI
    const knowledge = await extractKnowledge(fullContent);
    checkTimeout();
    console.log(`[train-agent] Done. Business: ${knowledge.business_name}, Category: ${knowledge.category}, Time: ${Date.now() - overallStart}ms`);
    return jsonResponse({
      success: true,
      data: knowledge,
      pages_analyzed: pagesAnalyzed,
      pages_found: keyLinks.length
    });
  } catch (err) {
    console.error('[train-agent] Error:', String(err));
    const message = String(err).includes('timed out') || String(err).includes('aborted') ? 'Analysis timed out. Please try again — some websites take longer to read.' : 'Something went wrong. Please try again.';
    return jsonResponse({
      success: false,
      error: message
    }, 500);
  }
});
