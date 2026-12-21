import pg from 'pg';
import Parser from 'rss-parser';

const { Pool } = pg;
const parser = new Parser();

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const GROQ_KEY = process.env.GROQ_API_KEY;
const DISCORD_URL = process.env.DISCORD_WEBHOOK_URL;
const SHEET_URL = process.env.SHEET_WEBHOOK_URL;
const SHEET_SECRET = process.env.SHEET_SECRET;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const KEYWORDS = [
  'seed', 'pre-seed', 'launch hn', 'yc', 'ai', 'saas',
  'api', 'developer', 'automation', 'python', 'typescript', 'agent', 'b2b', 'raises'
];

async function fetchText(url, timeoutMs = 8000) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'User-Agent': 'SeedScoutBot/1.0' }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.text();
}

async function fetchFeeds() {
  const candidates = [];

  // 1. HN Launch JSON API
  try {
    const raw = await fetchText('https://hn.algolia.com/api/v1/search_by_date?query=%22Launch%20HN%22&tags=story&hitsPerPage=15');
    const data = JSON.parse(raw);
    for (const hit of data.hits || []) {
      const rawTitle = hit.title || '';
      const cleanStory = (hit.story_text || '').replace(/&#x2F;/g, '/').replace(/&amp;/g, '&');
      const urls = cleanStory.match(/https?:\/\/[^\s"'<>)]+/g) || [];
      const startupUrl = hit.url || urls.find(u =>
        !u.includes('youtube.com') && !u.includes('youtu.be') &&
        !u.includes('loom.com') && !u.includes('ycombinator.com')
      ) || `https://news.ycombinator.com/item?id=${hit.objectID}`;

      const text = `${rawTitle} ${cleanStory}`.toLowerCase();
      if (!KEYWORDS.some(k => text.includes(k))) continue;

      let host = startupUrl;
      try { host = new URL(startupUrl).hostname.replace(/^www\./, ''); } catch {}

      candidates.push({
        title: `${rawTitle} — ${cleanStory.replace(/<[^>]*>/g, ' ').slice(0, 120)}`.slice(0, 180),
        source: 'HN_LAUNCH',
        source_url: startupUrl,
        domain: `${host}::${hit.objectID}`
      });
    }
  } catch (err) {
    console.error('HN feed failed:', err.message);
  }

  // 2. US, EU & India Google News RSS feeds
  const rssSources = [
    { source: 'US_NEWS', url: 'https://news.google.com/rss/search?q=%22seed+round%22+OR+%22pre-seed%22+AI+SaaS+when:7d&hl=en-US&gl=US&ceid=US:en' },
    { source: 'EU_STARTUPS', url: 'https://news.google.com/rss/search?q=(site:eu-startups.com+OR+site:tech.eu)+seed+when:7d&hl=en-US&gl=GB&ceid=GB:en' },
    { source: 'ENTRACKR', url: 'https://news.google.com/rss/search?q=(site:entrackr.com+OR+site:inc42.com)+seed+when:7d&hl=en-IN&gl=IN&ceid=IN:en' }
  ];

  for (const feed of rssSources) {
    try {
      const xml = await fetchText(feed.url);
      const parsed = await parser.parseString(xml);
      for (const item of parsed.items || []) {
        const title = item.title || '';
        const link = item.link || '';
        const combined = `${title} ${item.contentSnippet || ''}`.toLowerCase();
        if (!link || !KEYWORDS.some(k => combined.includes(k))) continue;

        let slugKey = link;
        try {
          const u = new URL(link);
          slugKey = `${u.hostname.replace(/^www\./, '')}${u.pathname}`;
        } catch {}

        candidates.push({
          title: title.slice(0, 180),
          source: feed.source,
          source_url: link,
          domain: slugKey
        });
      }
    } catch (err) {
      console.error(`${feed.source} failed:`, err.message);
    }
  }

  return candidates.slice(0, 40);
}

async function scoreWithGroq(item, pageText) {
  const prompt = `Analyze this startup announcement for a CS undergrad in India seeking remote Python/TypeScript/AI internships or paid trials.
Title: ${item.company_name}
Source: ${item.source}
Page Text: ${pageText}

Return ONLY valid JSON:
{
  "company_name": "short company name",
  "region": "INDIA" or "EU" or "US" or "OTHER",
  "funding_stage": "Pre-Seed" or "Seed" or "Launch" or "Unknown",
  "remote_location": "Global Remote / US Remote / EU Remote / City or Unknown",
  "salary_or_funding": "Salary or funding amount if mentioned, else funding stage",
  "deadline_or_window": "Explicit deadline if stated, else Best Outreach Window",
  "fit_score": integer 1 to 10 (8+ if small AI/SaaS/DevTools/API startup, under 4 if blog post/essay/hardware),
  "suggested_hook": "1 genuine specific observation about their product"
}`;

  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GROQ_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: 'openai/gpt-oss-20b',
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: 'Return valid JSON only.' },
          { role: 'user', content: prompt }
        ]
      })
    });

    if (res.status === 429 || res.status >= 500) {
      await sleep(3000 * attempt);
      continue;
    }
    if (!res.ok) throw new Error(`Groq HTTP ${res.status}`);
    const data = await res.json();
    const raw = String(data.choices?.[0]?.message?.content || '').replace(/```json|```/gi, '').trim();
    return JSON.parse(raw);
  }
  throw new Error('Groq exhausted retries');
}

async function sendDiscord(lead) {
  const timing = lead.region === 'INDIA'
    ? '🔥 SEND TODAY (India active)'
    : lead.region === 'EU'
      ? '🇪🇺 Send Jan 2–6 (2:00 PM IST)'
      : '🇺🇸 Send Jan 2–6 (7:30 PM IST)';

  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(DISCORD_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: `🚀 **${lead.company_name}** (${lead.region} · ${lead.salary_or_funding}) — **Fit: ${lead.fit_score}/10**\n⏰ ${timing}\n📧 **Email:** ${lead.contact_email || 'Check site/X'}\n🔗 ${lead.source_url}\n💡 **Hook:** ${lead.suggested_hook}`
      })
    });
    if (res.status === 429) {
      await sleep(3000 * attempt);
      continue;
    }
    break;
  }
}

async function sendToSheet(lead) {
  await fetch(SHEET_URL, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ ...lead, secret: SHEET_SECRET })
  });
}

async function main() {
  const candidates = await fetchFeeds();
  console.log(`Found ${candidates.length} filtered candidates.`);

  let newItems = [];
  for (const c of candidates) {
    const res = await pool.query(
      `INSERT INTO seen_startups (domain, company_name, source, source_url, region)
       VALUES ($1, $2, $3, $4, 'PENDING')
       ON CONFLICT (domain) DO NOTHING
       RETURNING id, domain, company_name, source, source_url;`,
      [c.domain, c.title, c.source, c.source_url]
    );
    if (res.rows.length > 0) newItems.push(res.rows[0]);
  }

  console.log(`Processing ${newItems.length} brand-new startups.`);

  for (let i = 0; i < newItems.length; i++) {
    const item = newItems[i];
    try {
      const homeHtml = await fetchText(item.source_url).catch(() => '');
      const privacyUrl = `${item.source_url.replace(/\/$/, '')}/privacy`;
      const privacyHtml = await fetchText(privacyUrl, 5000).catch(() => '');
      const html = `${homeHtml} ${privacyHtml}`;

      const rawEmails = html.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
      const emails = [...new Set(rawEmails)].filter(e =>
        !e.endsWith('.png') && !e.endsWith('.jpg') && !e.includes('sentry') && !e.includes('example.com')
      );

      const cleanText = html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 1500);

      const scored = await scoreWithGroq(item, cleanText);
      const region = String(scored.region || 'US').toUpperCase();
      const defaultWindow = region === 'INDIA' ? 'Send Today (India active)' : region === 'EU' ? 'Send Jan 2-6 (2:00 PM IST)' : 'Send Jan 2-6 (7:30 PM IST)';

      const updated = await pool.query(
        `UPDATE seen_startups
         SET company_name = $1, region = $2, funding_stage = $3, fit_score = $4,
             contact_email = NULLIF($5, ''), suggested_hook = $6,
             remote_location = $7, salary_or_funding = $8, deadline_or_window = $9
         WHERE id = $10 RETURNING *;`,
        [
          String(scored.company_name || item.company_name).slice(0, 120),
          region,
          String(scored.funding_stage || 'Unknown'),
          Number(scored.fit_score) || 5,
          emails[0] || '',
          String(scored.suggested_hook || ''),
          String(scored.remote_location || region),
          String(scored.salary_or_funding || scored.funding_stage || 'Unknown'),
          String(scored.deadline_or_window || defaultWindow),
          item.id
        ]
      );

      const lead = updated.rows[0];
      if (lead.fit_score >= 7) {
        await sendDiscord(lead);
        await sendToSheet(lead);
        await sleep(1500);
      }

      if ((i + 1) % 3 === 0) await sleep(1500);
    } catch (err) {
      console.error(`Failed ${item.source_url}:`, err.message);
      await pool.query(
        `INSERT INTO failed_runs (target_url, error_message) VALUES ($1, $2);`,
        [item.source_url, err.message]
      );
    }
  }

  await pool.end();
}

main().catch(async (err) => {
  console.error(err);
  await pool.end();
  process.exit(1);
});
