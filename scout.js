import pg from 'pg';
import Parser from 'rss-parser';

const { Pool } = pg;
const parser = new Parser({
  customFields: { item: ['region', 'category'] }
});

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const GROQ_KEY = process.env.GROQ_API_KEY;
const DISCORD_URL = process.env.DISCORD_WEBHOOK_URL;
const SHEET_URL = process.env.SHEET_WEBHOOK_URL;
const SHEET_SECRET = process.env.SHEET_SECRET;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const STARTUP_KEYWORDS = [
  'seed', 'pre-seed', 'launch hn', 'show hn', 'yc', 'ai', 'saas',
  'api', 'developer', 'automation', 'python', 'typescript', 'agent', 'b2b', 'raises', 'funding'
];

const DEV_TITLE_KEYWORDS = [
  'engineer', 'developer', 'programmer', 'backend', 'full stack', 'full-stack',
  'python', 'javascript', 'typescript', 'node', 'flask', 'fastapi',
  'ai', 'llm', 'ml', 'automation', 'intern', 'software', 'founding',
  'product engineer', 'forward deployed', 'werkstudent', 'working student'
];

const BLOCK_TITLE_KEYWORDS = [
  'senior', 'sr.', 'sr ', 'staff ', 'principal', 'director', 'vp ', 'head of',
  'lead ', 'architect', 'manager', 'account executive', 'account manager',
  'sales', 'marketing', 'recruiter', 'designer', '5+ years', '6+ years', '7+ years', '8+ years'
];

function isRelevantJuniorDev(title = '', extraText = '', tags = []) {
  const t = title.toLowerCase();
  const tagText = Array.isArray(tags) ? tags.join(' ').toLowerCase() : '';
  const hasDev = DEV_TITLE_KEYWORDS.some(k => t.includes(k) || tagText.includes(k));
  const isBlocked = BLOCK_TITLE_KEYWORDS.some(b => t.includes(b) || extraText.toLowerCase().includes(b));
  return hasDev && !isBlocked;
}

function isRegionFriendly(geo = '') {
  const g = geo.toLowerCase().trim();
  if (!g) return true;
  if (/usa only|us only|united states only|north america only|latam|latin america|uk only|canada only/.test(g)) return false;
  return /anywhere|worldwide|global|remote|india|apac|emea|europe|eu/.test(g);
}

function decodeHtml(str = '') {
  return str
    .replace(/&#x2F;/g, '/')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function extractEmails(text = '') {
  const raw = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
  return [...new Set(raw)].filter(e =>
    !e.endsWith('.png') && !e.endsWith('.jpg') && !e.endsWith('.example') &&
    !e.endsWith('.test') && !e.includes('sentry') && !e.includes('example.com')
  );
}

async function fetchText(url, timeoutMs = 9000) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'User-Agent': 'SeedScoutBot/1.0 (+https://github.com)' }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.text();
}

async function callGroqJSON(prompt) {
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

async function sendDiscord(content) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(DISCORD_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: content.slice(0, 1950) })
    });
    if (res.status === 429) {
      await sleep(3000 * attempt);
      continue;
    }
    break;
  }
}

async function sendToSheet(payload) {
  await fetch(SHEET_URL, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ ...payload, secret: SHEET_SECRET })
  });
}

// ==========================================
// PART A: EXPANDED STARTUP SCOUT -> Sheet1
// ==========================================
async function runStartupScout() {
  const existing = await pool.query('SELECT domain FROM seen_startups');
  const seenDomains = new Set(existing.rows.map(r => r.domain));
  const candidates = [];

  // 1. HN Launch + Show HN (brand new startups & AI/dev launches)
  const hnQueries = [
    { label: 'HN_LAUNCH', url: 'https://hn.algolia.com/api/v1/search_by_date?query=%22Launch%20HN%22&tags=story&hitsPerPage=25' },
    { label: 'SHOW_HN', url: 'https://hn.algolia.com/api/v1/search_by_date?tags=show_hn&hitsPerPage=30' }
  ];

  for (const hq of hnQueries) {
    try {
      const raw = await fetchText(hq.url);
      const data = JSON.parse(raw);
      let added = 0;
      for (const hit of data.hits || []) {
        if (added >= 6) break;
        const rawTitle = hit.title || '';
        const cleanStory = decodeHtml(hit.story_text || '');
        const urls = cleanStory.match(/https?:\/\/[^\s"'<>)]+/g) || [];
        const startupUrl = hit.url || urls.find(u =>
          !u.includes('youtube.com') && !u.includes('youtu.be') &&
          !u.includes('loom.com') && !u.includes('ycombinator.com')
        ) || `https://news.ycombinator.com/item?id=${hit.objectID}`;

        const text = `${rawTitle} ${cleanStory}`.toLowerCase();
        if (!STARTUP_KEYWORDS.some(k => text.includes(k))) continue;

        let host = startupUrl;
        try { host = new URL(startupUrl).hostname.replace(/^www\./, ''); } catch {}
        const domainKey = `${host}::${hit.objectID}`;
        if (seenDomains.has(domainKey)) continue;

        candidates.push({
          title: `${rawTitle} — ${cleanStory.replace(/<[^>]*>/g, ' ').slice(0, 120)}`.slice(0, 180),
          source: hq.label,
          source_url: startupUrl,
          domain: domainKey
        });
        seenDomains.add(domainKey);
        added++;
      }
    } catch (err) {
      console.error(`${hq.label} failed:`, err.message);
    }
  }

  // 2. Broader US, EU & India Startup Funding Feeds
  const rssSources = [
    { source: 'US_NEWS', url: 'https://news.google.com/rss/search?q=(site:techcrunch.com+OR+site:finsmes.com+OR+site:alleywatch.com)+(%22seed%22+OR+%22pre-seed%22)+(AI+OR+software+OR+SaaS)+when:7d&hl=en-US&gl=US&ceid=US:en' },
    { source: 'EU_STARTUPS', url: 'https://news.google.com/rss/search?q=(site:eu-startups.com+OR+site:tech.eu+OR+site:sifted.eu+OR+site:uktech.news)+(%22seed%22+OR+%22pre-seed%22)+when:7d&hl=en-US&gl=GB&ceid=GB:en' },
    { source: 'ENTRACKR', url: 'https://news.google.com/rss/search?q=(site:entrackr.com+OR+site:inc42.com+OR+site:yourstory.com)+(%22seed%22+OR+%22pre-seed%22+OR+funding)+(AI+OR+SaaS)+when:7d&hl=en-IN&gl=IN&ceid=IN:en' }
  ];

  for (const feed of rssSources) {
    try {
      const xml = await fetchText(feed.url);
      const parsed = await parser.parseString(xml);
      let added = 0;
      for (const item of parsed.items || []) {
        if (added >= 6) break;
        const title = item.title || '';
        const link = item.link || '';
        const combined = `${title} ${item.contentSnippet || ''}`.toLowerCase();
        if (!link || !STARTUP_KEYWORDS.some(k => combined.includes(k))) continue;

        let slugKey = link;
        try {
          const u = new URL(link);
          slugKey = `${u.hostname.replace(/^www\./, '')}${u.pathname}`;
        } catch {}
        if (seenDomains.has(slugKey)) continue;

        candidates.push({ title: title.slice(0, 180), source: feed.source, source_url: link, domain: slugKey });
        seenDomains.add(slugKey);
        added++;
      }
    } catch (err) {
      console.error(`${feed.source} failed:`, err.message);
    }
  }

  const newItems = [];
  for (const c of candidates.slice(0, 22)) {
    const res = await pool.query(
      `INSERT INTO seen_startups (domain, company_name, source, source_url, region)
       VALUES ($1, $2, $3, $4, 'PENDING')
       ON CONFLICT (domain) DO NOTHING
       RETURNING id, domain, company_name, source, source_url;`,
      [c.domain, c.title, c.source, c.source_url]
    );
    if (res.rows.length > 0) newItems.push(res.rows[0]);
  }

  console.log(`New startups to process: ${newItems.length}`);

  for (let i = 0; i < newItems.length; i++) {
    const item = newItems[i];
    try {
      const homeHtml = await fetchText(item.source_url).catch(() => '');
      const privacyHtml = await fetchText(`${item.source_url.replace(/\/$/, '')}/privacy`, 5000).catch(() => '');
      const html = `${homeHtml} ${privacyHtml}`;
      const emails = extractEmails(html);

      const cleanText = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1400);

      const scored = await callGroqJSON(`Analyze this startup announcement for a CS undergrad in India seeking remote Python/JS/AI internships or trials.
Title: ${item.company_name}
Source: ${item.source}
Page Text: ${cleanText}

Return ONLY valid JSON:
{
  "company_name": "short company name",
  "region": "INDIA" or "EU" or "US" or "OTHER",
  "funding_stage": "Pre-Seed" or "Seed" or "Launch" or "Unknown",
  "remote_location": "Global Remote / US Remote / EU Remote / City or Unknown",
  "salary_or_funding": "Salary or funding amount if mentioned, else funding stage",
  "deadline_or_window": "Explicit deadline if stated, else Unknown",
  "fit_score": integer 1 to 10 (8+ if software/AI/SaaS/DevTools startup, under 4 if blog post/hardware/biotech/VC fund/non-tech),
  "suggested_hook": "1 genuine specific observation about their product"
}`);

      const region = String(scored.region || 'US').toUpperCase();
      const defaultWindow = region === 'INDIA' ? 'Send Today (India active)' : region === 'EU' ? 'Send Jan 2-6 (2:00 PM IST)' : 'Send Jan 2-6 (7:30 PM IST)';
      const rawDeadline = String(scored.deadline_or_window || '');
      const deadline = (!rawDeadline || /unknown|best outreach/i.test(rawDeadline)) ? defaultWindow : rawDeadline;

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
          deadline,
          item.id
        ]
      );

      const lead = updated.rows[0];
      if (lead.fit_score >= 7) {
        await sendDiscord(`🚀 **Startup:** **${lead.company_name}** (${lead.region} · ${lead.salary_or_funding}) — **Fit: ${lead.fit_score}/10**\n⏰ ${lead.deadline_or_window}\n📧 **Email:** ${lead.contact_email || 'Check site/X'}\n🔗 ${lead.source_url}\n💡 **Hook:** ${lead.suggested_hook}`);
        await sendToSheet({ ...lead, sheet_name: 'Sheet1' });
        await sleep(1500);
      }

      if ((i + 1) % 3 === 0) await sleep(1500);
    } catch (err) {
      await pool.query(`INSERT INTO failed_runs (target_url, error_message) VALUES ($1, $2);`, [item.source_url, err.message]);
    }
  }
}

// ==========================================
// PART B: DEEP PAGINATED REMOTE JOBS -> Jobs
// ==========================================
async function runJobScout() {
  const existing = await pool.query('SELECT job_key FROM seen_jobs');
  const seenKeys = new Set(existing.rows.map(r => r.job_key));
  const candidates = [];

  function pushJob(job) {
    if (seenKeys.has(job.job_key)) return false;
    seenKeys.add(job.job_key);
    candidates.push(job);
    return true;
  }

  // 1. HN "Who is hiring?" (scans full thread for next 5 unseen matches)
  try {
    const searchRaw = await fetchText('https://hn.algolia.com/api/v1/search_by_date?query=%22Ask%20HN%3A%20Who%20is%20hiring%22&tags=story&hitsPerPage=3');
    const searchData = JSON.parse(searchRaw);
    const thread = (searchData.hits || []).find(h => (h.title || '').toLowerCase().startsWith('ask hn: who is hiring'));
    if (thread) {
      const threadRaw = await fetchText(`https://hn.algolia.com/api/v1/items/${thread.objectID}`, 12000);
      const threadData = JSON.parse(threadRaw);
      let added = 0;
      for (const comment of threadData.children || []) {
        if (added >= 5) break;
        const clean = decodeHtml(comment.text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        const lower = clean.toLowerCase();
        if (lower.includes('remote') && isRegionFriendly(lower) && isRelevantJuniorDev(clean.slice(0, 160))) {
          const urls = clean.match(/https?:\/\/[^\s)]+/g) || [];
          const emails = extractEmails(clean);
          const ok = pushJob({
            job_key: `hn_hiring::${comment.id}`,
            company_name: clean.split('|')[0].slice(0, 60) || 'HN Startup',
            role_title: 'See posting',
            source: 'HN_WHO_IS_HIRING',
            remote_location: 'Remote (check)',
            salary: 'Check posting',
            apply_link: urls[0] || `https://news.ycombinator.com/item?id=${comment.id}`,
            prefound_email: emails[0] || '',
            raw_text: clean.slice(0, 1400)
          });
          if (ok) added++;
        }
      }
    }
  } catch (err) {
    console.error('HN Who is hiring failed:', err.message);
  }

  // 2. Himalayas (5 cursor pages = 100 newest jobs scanned)
  try {
    let cursor = '';
    let added = 0;
    for (let page = 0; page < 5 && added < 5; page++) {
      const url = cursor
        ? `https://himalayas.app/jobs/api?limit=20&cursor=${encodeURIComponent(cursor)}`
        : 'https://himalayas.app/jobs/api?limit=20';
      const data = JSON.parse(await fetchText(url));
      for (const j of data.jobs || []) {
        if (added >= 5) break;
        const seniority = Array.isArray(j.seniority) ? j.seniority.join(' ') : '';
        const locList = Array.isArray(j.locationRestrictions) && j.locationRestrictions.length > 0
          ? j.locationRestrictions.join(', ')
          : 'Worldwide';
        const link = j.applicationLink || j.guid || (j.companySlug ? `https://himalayas.app/companies/${j.companySlug}` : 'https://himalayas.app/jobs');

        if (!isRelevantJuniorDev(j.title, seniority, j.categories || []) || !isRegionFriendly(locList)) continue;
        const sal = j.minSalary ? `${j.minSalary}-${j.maxSalary || ''} ${j.salaryPeriod || ''}`.trim() : 'Not listed';

        if (pushJob({
          job_key: `himalayas::${j.guid || `${j.companySlug}::${j.title}`}`,
          company_name: j.companyName || 'Himalayas Startup',
          role_title: j.title,
          source: 'HIMALAYAS',
          remote_location: locList,
          salary: sal,
          apply_link: link,
          raw_text: `${j.title} at ${j.companyName}. Seniority: ${seniority}. Location: ${locList}. Salary: ${sal}. ${(j.excerpt || '').slice(0, 1000)}`
        })) added++;
      }
      cursor = data.nextCursor || '';
      if (!cursor) break;
    }
  } catch (err) {
    console.error('Himalayas failed:', err.message);
  }

  // 3. Arbeitnow EU (2 pages = ~200 jobs scanned)
  try {
    let added = 0;
    for (let page = 1; page <= 2 && added < 5; page++) {
      const data = JSON.parse(await fetchText(`https://www.arbeitnow.com/api/job-board-api?page=${page}`));
      for (const j of data.data || []) {
        if (added >= 5) break;
        if (!j.remote || !isRelevantJuniorDev(j.title || '')) continue;
        if (pushJob({
          job_key: `arbeitnow::${j.slug}`,
          company_name: j.company_name,
          role_title: j.title,
          source: 'ARBEITNOW_EU',
          remote_location: `EU Remote (${j.location || 'Europe'})`,
          salary: 'Check link',
          apply_link: j.url,
          raw_text: `${j.title} at ${j.company_name}. Remote: true (${j.location}). ${(j.description || '').replace(/<[^>]+>/g, ' ').slice(0, 1000)}`
        })) added++;
      }
    }
  } catch (err) {
    console.error('Arbeitnow failed:', err.message);
  }

  // 4. Remotive (top 60)
  try {
    const data = JSON.parse(await fetchText('https://remotive.com/api/remote-jobs?category=software-dev&limit=60'));
    let added = 0;
    for (const j of data.jobs || []) {
      if (added >= 5) break;
      if (!isRelevantJuniorDev(j.title || '') || !isRegionFriendly(j.candidate_required_location || '')) continue;
      if (pushJob({
        job_key: `remotive::${j.id}`,
        company_name: j.company_name,
        role_title: j.title,
        source: 'REMOTIVE',
        remote_location: j.candidate_required_location || 'Worldwide',
        salary: j.salary || 'Not listed',
        apply_link: j.url,
        raw_text: `${j.title} at ${j.company_name}. Location: ${j.candidate_required_location}. Salary: ${j.salary}. ${(j.description || '').replace(/<[^>]+>/g, ' ').slice(0, 1000)}`
      })) added++;
    }
  } catch (err) {
    console.error('Remotive failed:', err.message);
  }

  // 5. Jobicy (top 50)
  try {
    const data = JSON.parse(await fetchText('https://jobicy.com/api/v2/remote-jobs?count=50&industry=dev'));
    let added = 0;
    for (const j of data.jobs || []) {
      if (added >= 5) break;
      if (!isRelevantJuniorDev(j.jobTitle, j.jobLevel || '') || !isRegionFriendly(j.jobGeo || '')) continue;
      const sal = j.annualSalaryMin ? `${j.annualSalaryMin}-${j.annualSalaryMax || ''} ${j.salaryCurrency || ''}`.trim() : 'Not listed';
      if (pushJob({
        job_key: `jobicy::${j.id}`,
        company_name: j.companyName || 'Jobicy Company',
        role_title: j.jobTitle,
        source: 'JOBICY',
        remote_location: j.jobGeo || 'Worldwide',
        salary: sal,
        apply_link: j.url,
        raw_text: `${j.jobTitle} at ${j.companyName}. Level: ${j.jobLevel}. Geo: ${j.jobGeo}. Salary: ${sal}. ${decodeHtml(j.jobExcerpt || '').replace(/<[^>]+>/g, ' ').slice(0, 1000)}`
      })) added++;
    }
  } catch (err) {
    console.error('Jobicy failed:', err.message);
  }

  // 6. We Work Remotely (full feed)
  try {
    const parsed = await parser.parseString(await fetchText('https://weworkremotely.com/categories/remote-programming-jobs.rss'));
    let added = 0;
    for (const j of parsed.items || []) {
      if (added >= 5) break;
      const reg = j.region || '';
      if (!isRelevantJuniorDev(j.title || '') || !isRegionFriendly(reg)) continue;
      const parts = (j.title || '').split(':');
      const company = parts.length > 1 ? parts[0].trim() : 'WWR Company';
      const role = parts.length > 1 ? parts.slice(1).join(':').trim() : j.title;
      if (pushJob({
        job_key: `wwr::${j.guid || j.link}`,
        company_name: company,
        role_title: role,
        source: 'WWR',
        remote_location: reg || 'Anywhere in the World',
        salary: 'Check link',
        apply_link: j.link,
        raw_text: `${role} at ${company}. Region: ${reg}. ${(j.contentSnippet || '').slice(0, 1000)}`
      })) added++;
    }
  } catch (err) {
    console.error('WWR failed:', err.message);
  }

  // 7. RemoteOK (top 100)
  try {
    const data = JSON.parse(await fetchText('https://remoteok.com/api'));
    let added = 0;
    for (const j of (Array.isArray(data) ? data.slice(1, 100) : [])) {
      if (added >= 5) break;
      if (!isRelevantJuniorDev(j.position || '', '', j.tags || []) || !isRegionFriendly(j.location || '')) continue;
      const sal = j.salary_min ? `$${j.salary_min}-$${j.salary_max || ''}` : 'Not listed';
      if (pushJob({
        job_key: `remoteok::${j.id}`,
        company_name: j.company || 'RemoteOK Company',
        role_title: j.position,
        source: 'REMOTEOK',
        remote_location: j.location || 'Worldwide',
        salary: sal,
        apply_link: j.apply_url || j.url,
        raw_text: `${j.position} at ${j.company}. Tags: ${(j.tags || []).join(', ')}. Location: ${j.location}. Salary: ${sal}. ${(j.description || '').replace(/<[^>]+>/g, ' ').slice(0, 1000)}`
      })) added++;
    }
  } catch (err) {
    console.error('RemoteOK failed:', err.message);
  }

  // 8. Working Nomads (top 100)
  try {
    const data = JSON.parse(await fetchText('https://www.workingnomads.com/api/exposed_jobs/'));
    let added = 0;
    for (const j of (Array.isArray(data) ? data.slice(0, 100) : [])) {
      if (added >= 5) break;
      const desc = decodeHtml(j.description || '').replace(/<[^>]+>/g, ' ');
      if (!isRelevantJuniorDev(j.title || '', desc) || !isRegionFriendly(j.location || '')) continue;
      if (/lemon\.io|toptal|bairesdev/i.test(desc)) continue;
      if (pushJob({
        job_key: `workingnomads::${j.url}`,
        company_name: j.company_name || 'Working Nomads',
        role_title: j.title,
        source: 'WORKING_NOMADS',
        remote_location: j.location || 'Remote',
        salary: 'Check link',
        apply_link: j.url,
        raw_text: `${j.title} (${j.company_name || 'Remote'}). Location: ${j.location || 'Remote'}. ${desc.slice(0, 1000)}`
      })) added++;
    }
  } catch (err) {
    console.error('Working Nomads failed:', err.message);
  }

  const newJobs = [];
  for (const j of candidates.slice(0, 22)) {
    const res = await pool.query(
      `INSERT INTO seen_jobs (job_key, company_name, role_title, source, apply_link)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (job_key) DO NOTHING
       RETURNING id, job_key, company_name, role_title, source, apply_link;`,
      [j.job_key, j.company_name.slice(0, 120), j.role_title.slice(0, 120), j.source, j.apply_link]
    );
    if (res.rows.length > 0) newJobs.push({ ...res.rows[0], meta: j });
  }

  console.log(`New jobs to process: ${newJobs.length}`);

  for (let i = 0; i < newJobs.length; i++) {
    const item = newJobs[i];
    const m = item.meta;
    try {
      const emails = extractEmails(m.raw_text);
      const email = m.prefound_email || emails[0] || '';

      const scored = await callGroqJSON(`Evaluate this remote software job/internship for a 2027 CS undergrad in India (Python, JS/Node, Flask, PostgreSQL, Docker, LLMs).
Posting: ${m.raw_text}

Return ONLY valid JSON:
{
  "company_name": "clean company name",
  "role_title": "clean job title",
  "remote_location": "Worldwide / EU Remote / India / US Remote (check) etc.",
  "salary": "exact salary if listed, else Not listed",
  "fit_score": integer 1 to 10 (score <= 4 if requires 4+ years experience, US-only residency, fluent German only, or non-engineering role; score 7-10 if intern/junior/mid-friendly global remote matching Python/JS/AI),
  "why_fit": "1 short honest sentence on fit or location requirement"
}`);

      const updated = await pool.query(
        `UPDATE seen_jobs
         SET company_name = $1, role_title = $2, remote_location = $3, salary = $4,
             contact_email = NULLIF($5, ''), fit_score = $6, why_fit = $7
         WHERE id = $8 RETURNING *;`,
        [
          String(scored.company_name || item.company_name).slice(0, 120),
          String(scored.role_title || item.role_title).slice(0, 120),
          String(scored.remote_location || m.remote_location),
          String(scored.salary || m.salary),
          email,
          Number(scored.fit_score) || 5,
          String(scored.why_fit || ''),
          item.id
        ]
      );

      const job = updated.rows[0];
      if (job.fit_score >= 7) {
        await sendDiscord(`💼 **Remote Job (${job.source}):** **${job.role_title}** @ **${job.company_name}** — **Fit: ${job.fit_score}/10**\n🌍 **Location:** ${job.remote_location} | 💰 **Salary:** ${job.salary}\n📧 **Email:** ${job.contact_email || 'Apply via link'}\n🔗 **Apply:** ${job.apply_link}\n📝 ${job.why_fit}`);
        await sendToSheet({ ...job, sheet_name: 'Jobs' });
        await sleep(1500);
      }

      if ((i + 1) % 3 === 0) await sleep(1500);
    } catch (err) {
      await pool.query(`INSERT INTO failed_runs (target_url, error_message) VALUES ($1, $2);`, [item.apply_link, err.message]);
    }
  }
}

async function main() {
  await runStartupScout();
  await runJobScout();
  await pool.end();
}

main().catch(async (err) => {
  console.error(err);
  await pool.end();
  process.exit(1);
});
