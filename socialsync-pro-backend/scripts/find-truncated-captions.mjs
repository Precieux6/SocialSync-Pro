// socialsync-pro-backend/scripts/find-truncated-captions.mjs
// Liste en LECTURE SEULE les légendes qui semblent coupées en fin de texte.
// Aucune donnée n'est modifiée. Le résultat sert à décider, publication par publication.
//
// Usage (depuis socialsync-pro-backend) :
//   node scripts/find-truncated-captions.mjs                  # toutes les publications non publiées
//   node scripts/find-truncated-captions.mjs --all            # toutes, y compris publiées (contrôle seulement)
//   node scripts/find-truncated-captions.mjs --csv > coupees.csv
//
// Variables requises : SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (dans .env ou l'environnement).
import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import { looksComplete } from '../src/services/textGuards.js';

const args = new Set(process.argv.slice(2));
const INCLUDE_PUBLISHED = args.has('--all');
const CSV = args.has('--csv');
const PAGE = 1000;
const TAIL_HASHTAGS_RE = /(?:\s*#[\p{L}\p{N}_]+)+\s*$/u;
const TAIL_CHARS = 60;

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error('SUPABASE_URL ou SUPABASE_SERVICE_ROLE_KEY manquant.');
  process.exit(1);
}

const db = createClient(url, key, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});

// Une légende est jugée coupée si son corps (sans hashtags de fin) ne se termine pas proprement.
function isTruncated(caption) {
  const text = String(caption ?? '').trim();
  if (!text) return false;
  const body = text.replace(TAIL_HASHTAGS_RE, '').trim();
  return Boolean(body) && !looksComplete(body);
}

async function* allPosts() {
  let from = 0;
  for (;;) {
    let query = db
      .from('editorial_posts')
      .select('id, owner_id, post_date, platform, format, status, is_short, caption')
      .not('caption', 'is', null)
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1);
    if (!INCLUDE_PUBLISHED) query = query.neq('status', 'publie');

    const { data, error } = await query;
    if (error) throw new Error(`lecture : ${error.message}`);
    if (!data?.length) return;
    yield* data;
    if (data.length < PAGE) return;
    from += PAGE;
  }
}

const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;

async function main() {
  let scanned = 0;
  const found = [];

  for await (const p of allPosts()) {
    scanned += 1;
    if (isTruncated(p.caption)) found.push(p);
  }

  if (CSV) {
    console.log(['id', 'owner_id', 'post_date', 'platform', 'format', 'status', 'is_short', 'fin_de_legende']
      .map(csvCell).join(','));
    for (const p of found) {
      const tail = String(p.caption).trim().slice(-TAIL_CHARS).replace(/\s+/g, ' ');
      console.log([p.id, p.owner_id, p.post_date, p.platform, p.format, p.status, p.is_short, tail]
        .map(csvCell).join(','));
    }
  } else {
    console.log(`Légendes examinées : ${scanned}`);
    console.log(`Légendes qui semblent coupées : ${found.length}`);
    for (const p of found) {
      const tail = String(p.caption).trim().slice(-TAIL_CHARS).replace(/\s+/g, ' ');
      console.log(`- ${p.id} | ${p.post_date} | ${p.platform} | ${p.format} | ${p.status}${p.is_short ? ' | short' : ''}`);
      console.log(`    fin : « …${tail} »`);
    }
    console.log('\nAucune donnée modifiée. Vérifiez chaque cas avant toute correction.');
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
