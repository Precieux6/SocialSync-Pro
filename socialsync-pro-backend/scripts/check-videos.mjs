// socialsync-pro-backend/scripts/check-videos.mjs
import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import { S3Client, HeadObjectCommand } from '@aws-sdk/client-s3';

const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});
const r2 = new S3Client({
  region: 'auto',
  endpoint: process.env.R2_ENDPOINT,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
});

const { data: posts, error } = await db
  .from('editorial_posts')
  .select('id, post_date, status, video_url')
  .like('video_url', 'r2://%');
if (error) throw new Error(error.message);

let missing = 0;
for (const p of posts) {
  const m = /^r2:\/\/([^/]+)\/(.+)$/.exec(p.video_url);
  if (!m) continue;
  try {
    await r2.send(new HeadObjectCommand({ Bucket: m[1], Key: m[2] }));
  } catch {
    missing += 1;
    console.log(`MANQUANTE | ${p.id} | ${p.post_date} | ${p.status} | ${p.video_url}`);
  }
}
console.log(`Total : ${posts.length} vidéo(s) référencée(s), ${missing} manquante(s).`);
