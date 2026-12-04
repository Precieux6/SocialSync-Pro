// socialsync-pro-backend/src/services/shortsAgent.js
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { GoogleGenAI, Type, createPartFromUri, createUserContent } from '@google/genai';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { addDays, startOfWeek } from './calendarBlocks.js';

const run = promisify(execFile);
const NETWORKS = ['instagram', 'facebook', 'tiktok', 'youtube'];
const SLOTS = [{ name: 'temps_fort_1', offset: 2 }, { name: 'temps_fort_2', offset: 5 }]; // mercredi, samedi
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const r2 = new S3Client({
  region: 'auto',
  endpoint: process.env.R2_ENDPOINT,
  credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY },
});

const SCHEMA = {
  type: Type.OBJECT,
  properties: {
    segments: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          start: { type: Type.NUMBER },
          end: { type: Type.NUMBER },
          hook: { type: Type.STRING },
          caption: { type: Type.STRING },
          subtitles: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: { start: { type: Type.NUMBER }, end: { type: Type.NUMBER }, text: { type: Type.STRING } },
              required: ['start', 'end', 'text'],
            },
          },
        },
        required: ['start', 'end', 'hook', 'caption', 'subtitles'],
      },
    },
  },
  required: ['segments'],
};

const PROMPT = (scriptHint) => `
Tu analyses une vidéo d'enseignement en français (15 à 20 min). Choisis exactement 2 passages
de 30 à 60 secondes, les plus forts (accroche, révélation, image marquante, conseil immédiat).
- Chaque passage doit se comprendre seul, sans commencer ni finir au milieu d'une phrase.
- N'inclus pas d'appel daté (« vendredi soir », « lettre du jeudi ») ni de renvoi à la vidéo complète.
- N'invente aucun fait : reprends uniquement ce qui est dit dans la vidéo.
- Pour chaque passage : start et end en secondes depuis le début de la vidéo, un hook court,
  une légende de 500 caractères au maximum, et les sous-titres du passage avec leurs horodatages.
${scriptHint ? `Indices du script (passages marqués entre crochets) : ${scriptHint}` : ''}
Réponds uniquement en JSON conforme au schéma.`;

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// Analyse la vidéo avec Gemini et renvoie les deux segments
async function analyzeWithGemini(localPath, scriptHint) {
  let file = await ai.files.upload({ file: localPath, config: { mimeType: 'video/mp4' } });
  while (file.state === 'PROCESSING') {
    await sleep(5000);
    file = await ai.files.get({ name: file.name });
  }
  if (file.state !== 'ACTIVE') throw new Error(`Fichier Gemini non exploitable (${file.state}).`);

  try {
    const res = await ai.models.generateContent({
      model: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
      contents: createUserContent([createPartFromUri(file.uri, file.mimeType), PROMPT(scriptHint)]),
      config: { responseMimeType: 'application/json', responseSchema: SCHEMA },
    });
    const data = JSON.parse(res.text);
    if (!Array.isArray(data.segments) || data.segments.length !== 2) {
      throw new Error('Gemini n\'a pas renvoyé deux passages.');
    }
    return data.segments;
  } finally {
    await ai.files.delete({ name: file.name }).catch(() => {});
  }
}

const ts = (s) => {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = (s % 60).toFixed(3).padStart(6, '0').replace('.', ',');
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${sec}`;
};

// Sous-titres du passage, recalés sur son début
function toSrt(seg) {
  return seg.subtitles
    .filter((s) => s.end > seg.start && s.start < seg.end)
    .map((s, i) => `${i + 1}\n${ts(Math.max(0, s.start - seg.start))} --> ${ts(Math.max(0, Math.min(s.end, seg.end) - seg.start))}\n${s.text}\n`)
    .join('\n');
}

// Découpe 9:16, sous-titres incrustés
async function cutClip(src, seg, outPath, srtPath) {
  fs.writeFileSync(srtPath, toSrt(seg), 'utf8');
  await run('ffmpeg', [
    '-y', '-ss', String(seg.start), '-i', src, '-t', String(seg.end - seg.start),
    '-vf', `crop=ih*9/16:ih,scale=1080:1920,subtitles=${srtPath}:force_style='FontSize=16,Alignment=2'`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', '-b:a', '128k',
    outPath,
  ]);
}

// Téléverse le clip sur le domaine public (TikTok exige une URL vérifiée)
async function uploadClip(ownerId, localPath) {
  const key = `shorts/${ownerId}/${crypto.randomUUID()}.mp4`;
  await r2.send(new PutObjectCommand({
    Bucket: process.env.R2_BUCKET,
    Key: key,
    Body: fs.createReadStream(localPath),
    ContentType: 'video/mp4',
  }));
  return `${process.env.R2_PUBLIC_BASE.replace(/\/+$/, '')}/${key}`;
}

// Traite une publication « Vidéo long format » : deux shorts, quatre réseaux chacun
export async function makeShortsFor(db, longPost, scriptHint) {
  const weekStart = startOfWeek(longPost.post_date);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shorts-'));
  const srcPath = path.join(dir, 'source.mp4');

  // 1. Téléchargement de la source depuis R2
  const key = longPost.video_url.replace(/^r2:\/\/[^/]+\//, '');
  const obj = await r2.send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET, Key: key }));
  await new Promise((resolve, reject) => {
    obj.Body.pipe(fs.createWriteStream(srcPath)).on('finish', resolve).on('error', reject);
  });

  // 2. Analyse Gemini
  const segments = await analyzeWithGemini(srcPath, longPost.script);

  // 3. Découpe, téléversement, création des 4 publications par short
  const rows = [];
  for (let i = 0; i < SLOTS.length; i++) {
    const seg = segments[i];
    const outPath = path.join(dir, `${SLOTS[i].name}.mp4`);
    await cutClip(srcPath, seg, outPath, path.join(dir, `${SLOTS[i].name}.srt`));
    const url = await uploadClip(longPost.owner_id, outPath);
    const date = addDays(weekStart, SLOTS[i].offset);

    for (const platform of NETWORKS) {
      rows.push({
        owner_id: longPost.owner_id,
        user_id: longPost.owner_id,
        post_date: date,
        week_num: longPost.week_num,
        day_index: (SLOTS[i].offset) % 7,
        format: 'Vidéo courte',
        platform,
        publish_time: '18:00',
        brief: seg.hook,
        caption: seg.caption,
        video_url: url,
        source_post_id: longPost.id,
        status: 'brouillon',
        is_adhoc: false,
        ai_generated_at: new Date().toISOString(),
        reviewed_at: null,
      });
    }
  }
  const { error } = await db.from('editorial_posts').insert(rows);
  if (error) throw new Error(`création des shorts : ${error.message}`);

  await db.from('editorial_posts')
    .update({ shorts_done_at: new Date().toISOString() })
    .eq('id', longPost.id);

  fs.rmSync(dir, { recursive: true, force: true });
  return { created: rows.length };
}
