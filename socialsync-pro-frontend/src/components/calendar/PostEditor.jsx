// socialsync-pro-frontend/src/components/calendar/PostEditor.jsx
import React, { useEffect, useRef, useState } from 'react';
import {
  Document,
  Packer,
  Paragraph,
  TextRun,
  Footer,
  AlignmentType,
  BorderStyle,
} from 'docx';
import { jsPDF } from 'jspdf';
import { api, uploadFile, uploadFileWithProgress, isGenerationNotOpen } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import ShortsPanel from './ShortsPanel';
import BriefEditor from './BriefEditor';
import ContentProgressPanel from './ContentProgressPanel';
import GenerationProgressPanel from './GenerationProgressPanel';

const PLATFORMS = [
  { id: 'instagram', label: 'Instagram' },
  { id: 'facebook', label: 'Facebook' },
  { id: 'tiktok', label: 'TikTok' },
  { id: 'youtube', label: 'YouTube' },
];

const SUGGESTED_TAGS = ['@followers', '@everyone'];
const MAX_TAGS = 30;
const READ_ONLY_ROLE = 'Relecteur / Client';
const WEEKLY_QUOTA_BYTES = 5 * 1024 * 1024 * 1024; // 5 Go / 7 jours
const ACCEPTED_IMAGE_TYPES = 'image/jpeg, image/jpg';
const VIDEO_FORMAT_LIST = ['Vidéo courte', 'Vidéo long format', 'Séance YouTube', 'Live'];
// Suivi après « Publier maintenant » : une vérification toutes les 4 s, pendant 3 minutes au plus
const PUBLISH_POLL_MS = 4000;
const PUBLISH_POLL_MAX = 45;
const OBJECT_MISSING_CODE = 'OBJECT_MISSING';
const OBJECT_MISSING_MESSAGE =
  "Le fichier n'a pas été reçu par le stockage. Relancez l'envoi de la vidéo.";
const GENERATION_MAX_STEPS = 120;

const BRAND = {
  appName: 'SocialSync Pro',
  tagline: 'STUDIO ÉDITORIAL MULTI-PLATEFORMES',
  burgundy: [126, 48, 59],   // #7E303B
  gold: [214, 172, 102],     // #D6AC66
  goldDark: [158, 118, 49],  // #9E7631
  ink: [28, 25, 23],         // #1C1917
  muted: [120, 113, 108],    // stone-500
  paper: [244, 239, 230],    // #F4EFE6
};

const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const mondayOf = (iso) => addDays(iso, -((new Date(`${iso}T00:00:00Z`).getUTCDay() + 6) % 7));

const formatBytes = (bytes) => {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 Mo';
  const go = n / (1024 * 1024 * 1024);
  if (go >= 1) return `${go.toFixed(2)} Go`;
  return `${(n / (1024 * 1024)).toFixed(1)} Mo`;
};

const toForm = (post) => ({
  brief: post.brief || '',
  caption: post.caption || '',
  image_prompt: post.image_prompt || '',
  thumbnail_prompt: post.thumbnail_prompt || '',
  script: post.script || '',
  slides: post.slides?.length ? post.slides : [''],
  media_urls: post.media_urls || [],
  video_url: post.video_url || '',
  tags: post.tags || [],
  first_comment: post.first_comment || '',
});

const toLocalInputValue = (date, tz) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const v = (type) => parts.find((p) => p.type === type).value;
  return `${v('year')}-${v('month')}-${v('day')}T${v('hour')}:${v('minute')}`;
};

const isStageDirection = (text) => text.trim().startsWith('[');

const buildPdf = ({ title, theme, date, format, script }) => {
  const pdf = new jsPDF({ unit: 'pt', format: 'a4' });
  const W = pdf.internal.pageSize.getWidth();
  const H = pdf.internal.pageSize.getHeight();
  const M = 56;
  const contentW = W - M * 2;
  const BODY_TOP = 112;
  const BODY_BOTTOM = H - 70;
  let y = BODY_TOP;

  const newPageIfNeeded = (needed) => {
    if (y + needed > BODY_BOTTOM) {
      pdf.addPage();
      y = BODY_TOP;
    }
  };

  pdf.setFont('times', 'bold');
  pdf.setFontSize(20);
  pdf.setTextColor(...BRAND.ink);
  for (const line of pdf.splitTextToSize(title, contentW)) {
    pdf.text(line, M, y);
    y += 26;
  }
  y += 6;

  const infoLines = [
    ['Format', format],
    ['Thème de la semaine', theme],
    ['Date de publication', date],
  ];
  const boxH = infoLines.length * 18 + 16;
  pdf.setFillColor(...BRAND.paper);
  pdf.rect(M, y, contentW, boxH, 'F');
  pdf.setFillColor(...BRAND.gold);
  pdf.rect(M, y, 3, boxH, 'F');

  let iy = y + 22;
  infoLines.forEach(([label, value]) => {
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(9);
    pdf.setTextColor(...BRAND.goldDark);
    pdf.text(label.toUpperCase(), M + 16, iy);
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(10);
    pdf.setTextColor(...BRAND.ink);
    pdf.text(String(value || '-'), M + 170, iy);
    iy += 18;
  });
  y += boxH + 26;

  newPageIfNeeded(40);
  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(10);
  pdf.setTextColor(...BRAND.burgundy);
  pdf.text('SCRIPT À LIRE', M, y);
  y += 8;
  pdf.setDrawColor(...BRAND.gold);
  pdf.setLineWidth(0.8);
  pdf.line(M, y, M + contentW, y);
  y += 20;

  const paragraphs = (script || 'Aucun script rédigé.')
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  for (const paragraph of paragraphs) {
    const stage = isStageDirection(paragraph);
    pdf.setFont('helvetica', stage ? 'italic' : 'normal');
    pdf.setFontSize(11);
    pdf.setTextColor(...(stage ? BRAND.muted : BRAND.ink));
    for (const line of pdf.splitTextToSize(paragraph, contentW)) {
      newPageIfNeeded(17);
      pdf.text(line, M, y);
      y += 17;
    }
    y += 9;
  }

  const total = pdf.internal.getNumberOfPages();
  for (let i = 1; i <= total; i++) {
    pdf.setPage(i);

    pdf.setFillColor(...BRAND.burgundy);
    pdf.rect(0, 0, W, 72, 'F');
    pdf.setFillColor(...BRAND.gold);
    pdf.rect(0, 72, W, 3, 'F');

    pdf.setFont('times', 'bold');
    pdf.setFontSize(18);
    pdf.setTextColor(255, 255, 255);
    pdf.text(BRAND.appName, M, 38);

    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(7.5);
    pdf.setTextColor(...BRAND.gold);
    pdf.text(BRAND.tagline, M, 54);

    pdf.setDrawColor(...BRAND.gold);
    pdf.setLineWidth(0.5);
    pdf.line(M, H - 48, W - M, H - 48);

    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(8);
    pdf.setTextColor(...BRAND.muted);
    pdf.text(`Document généré depuis ${BRAND.appName}`, M, H - 34);
    pdf.text(`Page ${i} / ${total}`, W - M, H - 34, { align: 'right' });
  }

  return pdf.output('blob');
};

const buildDocx = async ({ title, theme, date, format, script }) => {
  const info = [
    ['Format', format],
    ['Thème de la semaine', theme],
    ['Date de publication', date],
  ];

  const children = [
    new Paragraph({
      spacing: { after: 120 },
      border: { bottom: { color: 'D6AC66', space: 6, style: BorderStyle.SINGLE, size: 12 } },
      children: [new TextRun({ text: BRAND.appName.toUpperCase(), bold: true, color: '7E303B', size: 20, characterSpacing: 40 })],
    }),
    new Paragraph({
      spacing: { before: 240, after: 240 },
      children: [new TextRun({ text: title, bold: true, size: 36, color: '1C1917', font: 'Georgia' })],
    }),
    ...info.map(([label, value]) => new Paragraph({
      spacing: { after: 60 },
      children: [
        new TextRun({ text: `${label} : `, bold: true, color: '9E7631', size: 20 }),
        new TextRun({ text: String(value || '-'), size: 20, color: '1C1917' }),
      ],
    })),
    new Paragraph({
      spacing: { before: 360, after: 200 },
      border: { bottom: { color: 'D6AC66', space: 4, style: BorderStyle.SINGLE, size: 8 } },
      children: [new TextRun({ text: 'SCRIPT À LIRE', bold: true, color: '7E303B', size: 20, characterSpacing: 20 })],
    }),
  ];

  const paragraphs = (script || 'Aucun script rédigé.')
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  for (const paragraph of paragraphs) {
    const stage = isStageDirection(paragraph);
    children.push(new Paragraph({
      spacing: { after: 180, line: 320 },
      children: [new TextRun({ text: paragraph, italics: stage, color: stage ? '78716C' : '1C1917', size: 22 })],
    }));
  }

  const doc = new Document({
    sections: [{
      properties: {},
      footers: {
        default: new Footer({
          children: [new Paragraph({
            alignment: AlignmentType.RIGHT,
            children: [new TextRun({ text: `Document généré depuis ${BRAND.appName}`, color: '78716C', size: 16 })],
          })],
        }),
      },
      children,
    }],
  });
  return Packer.toBlob(doc);
};

const saveBlob = (blob, filename) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
};

const getVideoFilename = (url, postId) => {
  try {
    const clean = decodeURIComponent(String(url || '').split('?')[0]);
    const last = clean.split('/').pop();
    return last || `video-post-${postId}.mp4`;
  } catch {
    return `video-post-${postId}.mp4`;
  }
};

// Bloc de contrôle d'un texte rédigé par l'IA : affichage, modification et enregistrement.
// La légende et le prompt miniature ont chacun leur bloc, pour être lus et corrigés séparément.
function ReviewBlock({ label, value, onChange, disabled, rows = 5, mono = false, maxLength, counter, onCopy, extra }) {
  const inputClass =
    'w-full bg-[#F4EFE6] border border-[#E2D5C3] rounded-xl p-3 text-xs text-stone-900 focus:outline-none focus:border-gold-500 leading-relaxed disabled:opacity-60';
  return (
    <section className="space-y-2 p-4 bg-white rounded-2xl border border-[#E2D5C3]">
      <div className="flex items-center justify-between gap-2">
        <label className="block text-xs font-bold uppercase tracking-wider text-stone-700">{label}</label>
        <div className="flex gap-2">
          {extra}
          {onCopy && (
            <button
              type="button"
              onClick={onCopy}
              disabled={!value}
              className="bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 text-xs font-bold px-3 py-1.5 rounded-xl hover:bg-[#E8DFC9] disabled:opacity-50"
            >
              Copier
            </button>
          )}
        </div>
      </div>
      <textarea
        rows={rows}
        value={value}
        disabled={disabled}
        maxLength={maxLength}
        onChange={(e) => onChange(e.target.value)}
        className={`${inputClass} ${mono ? 'font-mono' : ''}`}
      />
      {counter && <span className="text-[10px] text-stone-500">{counter}</span>}
    </section>
  );
}

export default function PostEditor({
  post,
  themeTitle,
  ownerTimezone,
  lockedPlatform = null,
  onUpdated,
  onDeleted,
  onClose,
  onRefresh,
  notify,
}) {
  const { userRole, activeSpace } = useAuth();
  const [form, setForm] = useState(toForm(post));
  const [platform, setPlatform] = useState(lockedPlatform || post.platform || 'instagram');
  const [tagInput, setTagInput] = useState('');
  const [scheduleAt, setScheduleAt] = useState(() =>
    toLocalInputValue(new Date(Date.now() + 60 * 60 * 1000), ownerTimezone || 'Europe/Paris')
  );
  const [busy, setBusy] = useState(false);
  const [uploadingMedia, setUploadingMedia] = useState(false);
  const [uploadBanner, setUploadBanner] = useState(null);
  const [downloadingVideo, setDownloadingVideo] = useState(false);
  const [deletingVideo, setDeletingVideo] = useState(false);
  const [previewUrl, setPreviewUrl] = useState('');
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [quota, setQuota] = useState({
    usedBytes: 0,
    limitBytes: WEEKLY_QUOTA_BYTES,
    remainingBytes: WEEKLY_QUOTA_BYTES,
  });
  const [videoCacheMeta, setVideoCacheMeta] = useState(null);
  // Suivi du résultat après « Publier maintenant » : { state: 'running' | 'published' | 'failed', detail }
  const [publishTrack, setPublishTrack] = useState(null);
  // Dernier fichier envoyé, conservé pour pouvoir relancer l'envoi après un refus du stockage
  const [failedUpload, setFailedUpload] = useState(null);
  // Suivi de la régénération de la thématique du jour et possibilité de prolongation
  const [generating, setGenerating] = useState(false);
  const [genLabel, setGenLabel] = useState(null);
  const [canExtendGen, setCanExtendGen] = useState(false);
  const [producedCount, setProducedCount] = useState(0);
  // Dernier message de rédaction, affiché sous le bouton, quelle que soit l'issue
  const [genNotice, setGenNotice] = useState(null);
  const pollRef = useRef(null);

  const [dayInfo, setDayInfo] = useState({ title: null, source: null, weekTheme: null });
  const [dayDraft, setDayDraft] = useState('');

  const readOnly = post.status === 'publie';
  const canEditDay = userRole !== READ_ONLY_ROLE;
  const dayLocked = post.status === 'programme';
  const canDelete = post.is_adhoc && !readOnly;
  const isVideo = VIDEO_FORMAT_LIST.includes(post.format);
  const isVerticalVideo = post.format === 'Vidéo courte';
  const isCarrousel = post.format === 'Carrousel';
  const needsReview = Boolean(post.ai_generated_at && !post.reviewed_at);
  // La légende part du script s'il existe, sinon du brief : l'un des deux suffit
  const hasScript = Boolean(form.script.trim() || form.brief.trim());
  // Prompt miniature : affiché pour toute vidéo, y compris les shorts issus d'une extraction
  const showThumbnailPrompt = isVideo;

  // Arrêt du suivi si l'éditeur se ferme ou si la publication change
  useEffect(() => () => {
    if (pollRef.current) clearInterval(pollRef.current);
  }, []);

  useEffect(() => {
    api.calendar.dailyTheme(post.post_date)
      .then((r) => {
        setDayInfo({ title: r.title, source: r.source, weekTheme: r.weekTheme });
        setDayDraft(r.title || '');
      })
      .catch(() => {});
  }, [post.post_date]);

  useEffect(() => {
    if (!isVideo) return;
    api.media.list()
      .then((r) => {
        if (r?.quota) setQuota(r.quota);
        const match = (r?.cache || []).find(
          (item) =>
            item.post_id === post.id ||
            (form.video_url && item.storage_path && form.video_url.includes(item.storage_path))
        );
        setVideoCacheMeta(match || null);
      })
      .catch(() => {});
  }, [isVideo, post.id, form.video_url]);

  const resolvePlayableVideoUrl = async (rawUrl) => {
    const clean = String(rawUrl || '').trim();
    if (!clean) return '';
    if (clean.startsWith('blob:')) return clean;
    if (/^https?:\/\//i.test(clean) && !clean.includes('/storage/v1/object/')) {
      return clean;
    }
    if (!api.media?.signedUrl) return clean;
    try {
      const r = await api.media.signedUrl({ url: clean, type: 'video', expiresIn: 900 });
      return r?.signedUrl || clean;
    } catch {
      return clean;
    }
  };

  useEffect(() => {
    let active = true;
    if (!isVideo || !form.video_url) {
      setPreviewUrl('');
      setLoadingPreview(false);
      return;
    }

    if (String(form.video_url).startsWith('blob:')) {
      setPreviewUrl(form.video_url);
      setLoadingPreview(false);
      return;
    }

    setLoadingPreview(true);
    resolvePlayableVideoUrl(form.video_url)
      .then((url) => {
        if (active) setPreviewUrl(url);
      })
      .finally(() => {
        if (active) setLoadingPreview(false);
      });

    return () => {
      active = false;
    };
  }, [isVideo, form.video_url]);

  const set = (key, value) => setForm((f) => ({ ...f, [key]: value }));

  const addTag = (raw) => {
    const tag = String(raw).trim();
    if (!tag || form.tags.includes(tag) || form.tags.length >= MAX_TAGS) return;
    set('tags', [...form.tags, tag]);
  };

  const removeTag = (tag) => set('tags', form.tags.filter((t) => t !== tag));

  const addSlide = () => set('slides', [...form.slides, '']);
  const updateSlide = (index, value) => {
    const newSlides = [...form.slides];
    newSlides[index] = value;
    set('slides', newSlides);
  };
  const removeSlide = (index) => {
    set('slides', form.slides.filter((_, i) => i !== index));
  };

  // Chemin de stockage : toujours préfixé par l'espace, exigé par les règles de stockage et le backend
  const spaceFolder = () => {
    if (!activeSpace?.ownerId) throw new Error('Espace non déterminé : rechargez la page.');
    return activeSpace.ownerId;
  };

  const handleImageUpload = async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;

    if (form.media_urls.length + files.length > 10) {
      notify('Vous pouvez téléverser un maximum de 10 fichiers images.');
      return;
    }

    setUploadingMedia(true);
    try {
      const folder = spaceFolder();
      const urls = await Promise.all(
        files.map((file, idx) =>
          uploadFile('media', `${folder}/posts/${post.id}/media_${Date.now()}_${idx}`, file)
        )
      );
      set('media_urls', [...form.media_urls, ...urls]);
      notify('Images ajoutées avec succès.');
    } catch (err) {
      notify(err.message || 'Erreur lors du téléversement des images.');
    } finally {
      setUploadingMedia(false);
    }
  };

  const removeMedia = (index) => {
    set('media_urls', form.media_urls.filter((_, i) => i !== index));
  };

  const runVideoUpload = async (file) => {
    const localBlobUrl = URL.createObjectURL(file);
    setUploadingMedia(true);
    setFailedUpload(null);
    setUploadBanner({
      fileName: file.name,
      sizeLabel: formatBytes(file.size),
      percent: 1,
      stage: 'Vérification du quota 5 Go / 7 jours...',
      error: null,
    });

    let url = null;
    try {
      const qCheck = await api.media.quota(file.size);
      if (qCheck?.quota) setQuota(qCheck.quota);
      if (qCheck && qCheck.allowed === false) {
        throw new Error(
          `Quota hebdomadaire dépassé : il reste ${formatBytes(qCheck.quota?.remainingBytes)} sur 5 Go (7 jours).`
        );
      }

      const folder = spaceFolder();
      const safe = file.name.replace(/[^\w.\-]+/g, '_');
      const storagePath = `${folder}/posts/${post.id}/video_${Date.now()}_${safe}`;
      url = await uploadFileWithProgress('videos', storagePath, file, ({ percent, stage }) => {
        setUploadBanner((prev) => ({
          ...(prev || { fileName: file.name, sizeLabel: formatBytes(file.size) }),
          percent,
          stage,
          error: null,
        }));
      });

      setUploadBanner((prev) => ({
        ...(prev || { fileName: file.name, sizeLabel: formatBytes(file.size) }),
        percent: 100,
        stage: 'Enregistrement dans la médiathèque et liaison à la publication...',
        error: null,
      }));

      const mediaKind = post.format === 'Vidéo courte' ? 'short' : 'long';

      const reg = await api.media.register({
        name: file.name,
        type: 'video',
        url,
        size: formatBytes(file.size),
        sizeBytes: file.size,
        postId: post.id,
        mimeType: file.type || 'video/mp4',
        mediaKind,
      });

      if (reg?.quota) setQuota(reg.quota);
      if (reg?.cache) setVideoCacheMeta(reg.cache);

      const updated = await api.calendar.updatePost(post.id, { ...form, platform, video_url: url });
      onUpdated(updated.post);
      set('video_url', url);
      setPreviewUrl(localBlobUrl);
      setUploadBanner(null);
      notify('Vidéo synchronisée — vous pouvez la prévisualiser ci-dessous.');
    } catch (err) {
      URL.revokeObjectURL(localBlobUrl);
      const missing = err?.code === OBJECT_MISSING_CODE || /introuvable|n'a pas été reçu/i.test(err?.message || '');
      const message = missing
        ? OBJECT_MISSING_MESSAGE
        : (err?.message || 'Erreur lors du téléversement de la vidéo.');
      setUploadBanner({
        fileName: file.name,
        sizeLabel: formatBytes(file.size),
        percent: 0,
        stage: missing ? 'Fichier absent du stockage' : 'Téléversement interrompu',
        error: message,
      });
      if (missing) setFailedUpload(file);
      notify(message);
    } finally {
      setUploadingMedia(false);
    }
  };

  const handleVideoUpload = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await runVideoUpload(file);
  };

  const retryVideoUpload = async () => {
    if (!failedUpload) return;
    await runVideoUpload(failedUpload);
  };

  const handleDeleteVideo = async () => {
    if (!form.video_url) return;
    if (!window.confirm('Supprimer définitivement cette vidéo de la publication et de Cloudflare R2 ?')) {
      return;
    }

    setDeletingVideo(true);
    try {
      if (String(previewUrl).startsWith('blob:')) {
        URL.revokeObjectURL(previewUrl);
      }
      const res = await api.media.deleteVideo({
        postId: post.id,
        url: form.video_url,
      });

      set('video_url', '');
      setPreviewUrl('');
      setVideoCacheMeta(null);
      setUploadBanner(null);
      if (res?.quota) setQuota(res.quota);
      if (res?.post) {
        onUpdated(res.post);
      } else {
        const updated = await api.calendar.updatePost(post.id, { ...form, platform, video_url: null });
        onUpdated(updated.post);
      }
      notify('Vidéo supprimée de la publication et de Cloudflare.');
    } catch (err) {
      const message = err?.message || 'Impossible de supprimer la vidéo.';
      setUploadBanner({
        fileName: getVideoFilename(form.video_url, post.id),
        percent: 0,
        stage: 'Échec de suppression',
        error: message,
      });
      notify(message);
    } finally {
      setDeletingVideo(false);
    }
  };

  const handleDownloadVideo = async () => {
    if (!form.video_url) return;
    const filename = getVideoFilename(form.video_url, post.id);
    setDownloadingVideo(true);
    try {
      const targetUrl = previewUrl || (await resolvePlayableVideoUrl(form.video_url));
      if (!targetUrl) throw new Error('Lien vidéo indisponible.');
      const response = await fetch(targetUrl);
      if (!response.ok) throw new Error(`Téléchargement direct indisponible (HTTP ${response.status}).`);
      const blob = await response.blob();
      saveBlob(blob, filename);
      notify('Vidéo téléchargée.');
    } catch (err) {
      const fallbackUrl = previewUrl || (await resolvePlayableVideoUrl(form.video_url));
      if (/^https?:\/\//i.test(fallbackUrl)) {
        const a = document.createElement('a');
        a.href = fallbackUrl;
        a.download = filename;
        a.target = '_blank';
        a.rel = 'noreferrer';
        a.click();
        notify('Ouverture du lien de téléchargement de la vidéo.');
      } else {
        notify(err?.message || 'Impossible de télécharger la vidéo.');
      }
    } finally {
      setDownloadingVideo(false);
    }
  };

  const downloadScript = async (format) => {
    const data = {
      title: `Script : ${post.format}`,
      theme: themeTitle,
      date: post.post_date,
      format: post.format,
      script: form.script,
    };
    try {
      const blob = format === 'pdf'
        ? await buildPdf(data)
        : await buildDocx(data);
      saveBlob(blob, `script-post-${post.id}.${format}`);
      notify(`Script téléchargé au format ${format.toUpperCase()}`);
    } catch (err) {
      notify(`Export ${format.toUpperCase()} impossible : ${err.message}`);
    }
  };

  const save = async () => {
    const r = await api.calendar.updatePost(post.id, { ...form, platform });
    onUpdated(r.post);
    return r.post;
  };

  const withBusy = async (fn) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      notify(e.message);
    } finally {
      setBusy(false);
    }
  };

  const reloadPost = async () => {
    const weekStart = mondayOf(post.post_date);
    const r = await api.calendar.posts(weekStart, addDays(weekStart, 6));
    const fresh = (r.posts || []).find((p) => p.id === post.id);
    if (fresh) {
      onUpdated(fresh);
      setForm(toForm(fresh));
    }
  };

  // Mise à jour après enregistrement du brief. La légende et les prompts ne sont rechargés que si le serveur
  // a purgé le contenu (changement de fond) : une simple retouche ne doit pas écraser ce qui est affiché.
  const onBriefSaved = (saved, generation = null) => {
    if (!saved) return;
    onUpdated(saved);
    const purged = Boolean(generation?.reset);
    setForm((f) => ({
      ...f,
      brief: saved.brief || '',
      ...(purged
        ? {
            caption: saved.caption || '',
            script: saved.script || '',
            image_prompt: saved.image_prompt || '',
            thumbnail_prompt: saved.thumbnail_prompt || '',
            slides: saved.slides?.length ? saved.slides : [''],
            tags: saved.tags || [],
            first_comment: saved.first_comment || '',
          }
        : {}),
    }));
  };

  const trackPublication = () => {
    if (pollRef.current) clearInterval(pollRef.current);
    setPublishTrack({ state: 'running', detail: 'Publication en cours sur le réseau...' });
    let tries = 0;

    pollRef.current = setInterval(async () => {
      tries += 1;
      try {
        const r = await api.calendar.status(post.id);
        const p = r.post;

        if (p.status === 'publie') {
          clearInterval(pollRef.current);
          setPublishTrack({ state: 'published', detail: 'Publication réussie.' });
          onUpdated({ ...post, ...p });
          if (onRefresh) await onRefresh();
          notify('Publication réussie sur le réseau.');
          return;
        }

        if (p.status === 'echec') {
          clearInterval(pollRef.current);
          const reason = p.last_error || 'raison inconnue';
          setPublishTrack({ state: 'failed', detail: `Échec de la publication : ${reason}` });
          onUpdated({ ...post, ...p });
          if (onRefresh) await onRefresh();
          notify(`Échec de la publication : ${reason}`);
          return;
        }

        if (p.status === 'brouillon') {
          clearInterval(pollRef.current);
          const reason = p.last_error || 'publication bloquée';
          setPublishTrack({ state: 'failed', detail: reason });
          onUpdated({ ...post, ...p });
          if (onRefresh) await onRefresh();
          notify(reason);
          return;
        }

        if (tries >= PUBLISH_POLL_MAX) {
          clearInterval(pollRef.current);
          setPublishTrack({
            state: 'running',
            detail: 'Toujours en file. Vérifiez le calendrier dans quelques minutes.',
          });
        }
      } catch {
        // Erreur réseau ponctuelle : on retente au tour suivant
      }
    }, PUBLISH_POLL_MS);
  };

  const runGenerationLoop = async (weekStart, initialProduced = 0) => {
    let produced = initialProduced;
    let interrupted = false;

    for (let step = 0; step < GENERATION_MAX_STEPS; step++) {
      const g = await api.ai.generateWeek(weekStart);
      const cur = Array.isArray(g.current) && g.current.length ? g.current[0] : null;
      produced += g.generated || 0;
      setProducedCount(produced);
      setGenLabel(
        cur
          ? `${cur.date} · ${cur.format} (${produced} rédigé(s))`
          : `Rédaction en cours... (${produced} rédigé(s))`
      );

      if (g.failed > 0) {
        interrupted = true;
        break;
      }
      if (g.done || g.skipped) {
        interrupted = false;
        break;
      }
      if (step === GENERATION_MAX_STEPS - 1) {
        interrupted = true;
      }
    }

    setCanExtendGen(interrupted);
    return { produced, interrupted };
  };

  // Thématique du jour : enregistrée, puis purge franche du jour (contenus de la journée, brief inclus).
  // Le brief est écrit par le serveur dès la saisie du thème ; le contenu complet n'est lancé que
  // dans la fenêtre vendredi-dimanche. Le bouton ne contourne jamais cette fenêtre.
  const regenerateDay = async () => {
    setGenerating(true);
    setBusy(true);
    setCanExtendGen(false);
    setProducedCount(0);
    setGenNotice(null);
    try {
      const title = dayDraft.trim();
      const weekStart = mondayOf(post.post_date);

      setGenLabel('Enregistrement de la thématique...');
      let r = await api.calendar.saveDailyTheme(post.post_date, title, false);

      // Contenus déjà validés : ils seront effacés et réécrits. Confirmation explicite requise.
      if (r.skippedValidated > 0) {
        const ok = window.confirm(
          `${r.skippedValidated} publication(s) validée(s) ce jour-là seront effacées et réécrites. Continuer ?`
        );
        if (!ok) {
          setGenNotice('Thématique non modifiée : aucun contenu n\u2019a été effacé.');
          return;
        }
        r = await api.calendar.saveDailyTheme(post.post_date, title, true);
      }

      // Fenêtre complète : la rédaction peut démarrer. Hors fenêtre : le serveur a seulement purgé et posé le brief.
      let opened = true;
      try {
        await api.calendar.requestWeek(weekStart);
      } catch (e) {
        if (!isGenerationNotOpen(e)) throw e;
        opened = false;
      }

      let produced = 0;
      let interrupted = false;
      if (opened) {
        setGenLabel('Démarrage de la rédaction...');
        const res = await runGenerationLoop(weekStart, 0);
        produced = res.produced;
        interrupted = res.interrupted;
      }

      setDayInfo((d) => ({ ...d, title: title || null, source: title ? 'humaine' : null }));
      await reloadPost();
      if (onRefresh) await onRefresh();

      const purged = r.reset || 0;
      if (!opened) {
        setGenNotice(
          `Thématique enregistrée. ${purged} contenu(s) effacé(s) et brief réécrit. ` +
          `Le contenu complet sera rédigé du ${r.opensOnLabel || 'vendredi'} au dimanche précédant la semaine.`
        );
      } else if (interrupted) {
        setGenNotice(`Rédaction interrompue (${produced} élément(s) rédigé(s)). Cliquez sur « Prolonger » pour continuer.`);
      } else {
        setGenNotice(produced
          ? `Thématique enregistrée. ${purged} contenu(s) effacé(s), ${produced} élément(s) rédigé(s).`
          : `Thématique enregistrée. ${purged} contenu(s) effacé(s). Rien d'autre à rédiger.`);
      }
      notify(genNotice || 'Thématique enregistrée.');
    } catch (e) {
      setCanExtendGen(true);
      setGenNotice(e.message);
      notify(e.message);
    } finally {
      setGenerating(false);
      setBusy(false);
    }
  };

  const extendGeneration = async () => {
    const weekStart = mondayOf(post.post_date);
    setGenerating(true);
    setBusy(true);
    setGenNotice(null);
    try {
      setGenLabel(`Prolongation en cours... (${producedCount} rédigé(s))`);
      const res = await runGenerationLoop(weekStart, producedCount);
      await reloadPost();
      if (onRefresh) await onRefresh();
      const msg = res.interrupted
        ? `Prolongation partielle (${res.produced} élément(s) rédigé(s)). Vous pouvez prolonger à nouveau.`
        : `Prolongation terminée (${res.produced} élément(s) rédigé(s)).`;
      setGenNotice(msg);
      notify(msg);
    } catch (e) {
      setCanExtendGen(true);
      setGenNotice(e.message);
      notify(e.message);
    } finally {
      setGenerating(false);
      setBusy(false);
    }
  };

  const onSave = () =>
    withBusy(async () => {
      await save();
      notify('Publication enregistrée.');
    });

  const onValidate = () =>
    withBusy(async () => {
      await save();
      const r = await api.calendar.validate(post.id);
      onUpdated(r.post);
      notify('Contenu validé.');
    });

  const onCopyText = async (text, label) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      notify(`${label} copié.`);
    } catch {
      notify('Copie impossible.');
    }
  };

  const onGeneratePrompt = () =>
    withBusy(async () => {
      const r = await api.ai.prompt(themeTitle, platform);
      if (isVideo) {
        set('thumbnail_prompt', r.prompt || '');
      } else {
        set('image_prompt', r.prompt || '');
      }
    });

  const onSchedule = () =>
    withBusy(async () => {
      await save();
      const r = await api.calendar.schedule(post.id, scheduleAt);
      onUpdated(r.post);
      notify('Publication programmée.');
    });

  const onPublishNow = () => {
    if (!window.confirm('Publier maintenant ?')) return;
    withBusy(async () => {
      await save();
      const r = await api.calendar.publishNow(post.id);
      onUpdated(r.post);
      if (r.dispatched === false) {
        notify(r.message);
      }
      trackPublication();
    });
  };

  const onCancelSchedule = () =>
    withBusy(async () => {
      const r = await api.calendar.cancelSchedule(post.id);
      onUpdated(r.post);
      notify('Programmation annulée.');
    });

  const onDelete = () => {
    if (!window.confirm('Supprimer cette publication ?')) return;
    withBusy(async () => {
      await api.calendar.deletePost(post.id);
      notify('Publication supprimée.');
      onDeleted(post.id);
    });
  };

  const inputClass =
    'w-full bg-[#F4EFE6] border border-[#E2D5C3] rounded-xl p-3 text-xs text-stone-900 focus:outline-none focus:border-gold-500 leading-relaxed disabled:opacity-60';

  return (
    <div className="bg-[#FAF7F2] border-2 border-gold-400 rounded-3xl p-6 space-y-6 shadow-2xl">
      {/* En-tête */}
      <div className="flex flex-col md:flex-row md:items-start justify-between gap-4 border-b border-[#E2D5C3] pb-4">
        <div>
          <span className="text-xs font-bold text-gold-700 uppercase tracking-widest">
            Configuration · {post.format}{post.is_adhoc ? ' (hors plan)' : ''}
          </span>
          <h3 className="font-serif font-bold text-xl text-stone-900 mt-1">
            {post.format} · {post.post_date}
          </h3>
          <p className="text-xs text-stone-500">Thème de la semaine : {themeTitle}</p>
        </div>
        {onClose && (
          <button
            onClick={onClose}
            type="button"
            className="text-xs font-bold text-stone-600 hover:text-stone-900 px-4 py-2 bg-[#F4EFE6] border border-[#E2D5C3] rounded-xl"
          >
            Retour ✕
          </button>
        )}
      </div>

      {/* Suivi de la publication immédiate */}
      {publishTrack && (
        <div
          className={`p-4 rounded-2xl border text-xs flex items-center justify-between gap-3 ${
            publishTrack.state === 'published'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : publishTrack.state === 'failed'
                ? 'bg-red-50 border-red-200 text-red-800'
                : 'bg-amber-50 border-amber-200 text-amber-900'
          }`}
        >
          <span className="font-bold">{publishTrack.detail}</span>
          {publishTrack.state !== 'running' && (
            <button
              type="button"
              onClick={() => setPublishTrack(null)}
              className="font-bold px-2 py-1 hover:opacity-70"
            >
              ✕
            </button>
          )}
        </div>
      )}

      {/* Bandeau de relecture */}
      {needsReview && (
        <div className="p-4 bg-amber-50 border border-amber-200 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <p className="text-xs font-bold text-amber-900">Contenu généré par l'IA, à relire</p>
            <p className="text-[11px] text-amber-800">
              Vérifiez le texte, le ton et les faits avant de valider. Toute modification demandera une nouvelle validation.
            </p>
          </div>
          <button
            type="button"
            onClick={onValidate}
            disabled={busy || readOnly}
            className="px-4 py-2 rounded-xl bg-emerald-700 text-white text-xs font-bold shadow hover:bg-emerald-800 shrink-0 disabled:opacity-50"
          >
            Valider le contenu
          </button>
        </div>
      )}

      {/* Thématique du jour */}
      <section className="space-y-2 p-4 bg-[#F4EFE6]/70 rounded-2xl border border-[#E2D5C3]">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1">
          <label className="text-xs font-bold uppercase tracking-wider text-stone-800">Thématique du jour</label>
          <span className="text-[10px] text-stone-500">
            {dayInfo.source === 'agent' ? 'Proposée par l’agent' : 'Saisie par vous'}
            {dayInfo.title ? '' : ' · aucune thématique propre : thème de la semaine'}
          </span>
        </div>
        <input
          type="text"
          value={dayDraft}
          maxLength={200}
          disabled={!canEditDay || busy || generating}
          onChange={(e) => setDayDraft(e.target.value)}
          placeholder={dayInfo.weekTheme ? `Repli : ${dayInfo.weekTheme}` : 'Ex. : Protection énergétique du foyer'}
          className={inputClass}
        />
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <p className="text-[10px] text-stone-500">
            Modifier la thématique efface les contenus de ce jour (brief inclus), puis réécrit le brief.
            Le contenu complet ne se rédige que du vendredi au dimanche précédant la semaine.
            Une publication modifiée à la main est conservée.
          </p>
          {canEditDay && (
            <div className="flex items-center gap-2 flex-wrap">
              {canExtendGen && !generating && (
                <button
                  type="button"
                  onClick={extendGeneration}
                  disabled={busy || dayLocked || readOnly}
                  className="px-4 py-2 rounded-xl bg-amber-600 text-white text-xs font-bold shadow hover:bg-amber-700 whitespace-nowrap disabled:opacity-50"
                >
                  Prolonger la rédaction ↻
                </button>
              )}
              <button
                type="button"
                onClick={regenerateDay}
                disabled={busy || generating || dayLocked || readOnly}
                title={dayLocked ? 'Annulez la programmation pour modifier la thématique' : undefined}
                className="px-4 py-2 rounded-xl bg-stone-900 text-amber-200 text-xs font-bold shadow hover:bg-stone-800 whitespace-nowrap disabled:opacity-50"
              >
                {generating ? 'Rédaction en cours...' : 'Modifier et générer 🤖'}
              </button>
            </div>
          )}
        </div>
        {genNotice && !generating && (
          <p className="text-[11px] font-bold text-stone-700">{genNotice}</p>
        )}
      </section>

      {/* Progression de la régénération de la thématique */}
      <GenerationProgressPanel
        weekStart={mondayOf(post.post_date)}
        active={generating || canExtendGen}
        label={genLabel}
        title="Régénération de la thématique"
      />

      {/* Réseau */}
      {lockedPlatform ? (
        <p className="text-xs font-bold uppercase tracking-wider text-stone-600">
          Réseau : {PLATFORMS.find((p) => p.id === lockedPlatform)?.label || lockedPlatform}
        </p>
      ) : (
        <div className="space-y-2">
          <label className="block text-xs font-bold uppercase tracking-wider text-stone-600">Réseau social cible</label>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {PLATFORMS.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => setPlatform(p.id)}
                className={`py-2.5 px-3 rounded-xl text-xs font-bold transition-all border ${
                  platform === p.id
                    ? 'bg-stone-900 text-amber-200 border-stone-900 shadow'
                    : 'bg-[#F4EFE6] text-stone-700 border-[#E2D5C3] hover:bg-[#E8DFC9]'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Brief : lecture par défaut, « Modifier » pour changer. Enregistré pour toute l'équipe. */}
      <BriefEditor
        post={{ ...post, brief: form.brief }}
        canEdit={canEditDay && !readOnly}
        notify={notify}
        onSaved={onBriefSaved}
      />

      {/* Médias / vidéo */}
      {!isVideo ? (
        <section className="space-y-3 p-4 bg-[#F4EFE6]/70 rounded-2xl border border-[#E2D5C3]">
          <div className="flex items-center justify-between">
            <div>
              <label className="text-xs font-bold uppercase tracking-wider text-stone-800 block">Médias associés (Images)</label>
              <span className="text-[10px] text-stone-500">Format JPEG recommandé pour Instagram (Max 10)</span>
            </div>
            {!readOnly && form.media_urls.length < 10 && (
              <label
                className={`px-3 py-1.5 bg-stone-900 text-amber-200 text-xs font-bold rounded-xl cursor-pointer shadow hover:bg-stone-800 ${
                  uploadingMedia ? 'opacity-50 pointer-events-none' : ''
                }`}
              >
                📁 {uploadingMedia ? 'Envoi...' : 'Ajouter des images'}
                <input type="file" multiple accept={ACCEPTED_IMAGE_TYPES} className="hidden" onChange={handleImageUpload} />
              </label>
            )}
          </div>
          {form.media_urls.length > 0 && (
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 pt-2">
              {form.media_urls.map((url, idx) => (
                <div key={idx} className="relative group rounded-xl overflow-hidden border border-[#E2D5C3] bg-white h-20">
                  <img src={url} alt={`Media ${idx + 1}`} className="w-full h-full object-cover" />
                  {!readOnly && (
                    <button
                      type="button"
                      onClick={() => removeMedia(idx)}
                      className="absolute top-1 right-1 bg-red-600 text-white rounded-full w-5 h-5 flex items-center justify-center text-[10px] opacity-80 hover:opacity-100"
                    >
                      ✕
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      ) : (
        <section className="space-y-4 p-4 bg-[#F4EFE6]/70 rounded-2xl border border-[#E2D5C3]">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <label className="text-xs font-bold uppercase tracking-wider text-stone-800 block">Vidéo associée</label>
              <span className="text-[10px] text-stone-500">
                {isVerticalVideo ? 'Aperçu vertical 9:16 (Reel / Short)' : 'Aperçu horizontal 16:9'}
                {' · '}Quota équipe (7j) : {formatBytes(quota.usedBytes)} / {formatBytes(quota.limitBytes)}
              </span>
            </div>
            {!readOnly && (
              <label
                className={`px-3 py-1.5 bg-stone-900 text-amber-200 text-xs font-bold rounded-xl cursor-pointer shadow hover:bg-stone-800 ${
                  uploadingMedia || deletingVideo ? 'opacity-50 pointer-events-none' : ''
                }`}
              >
                🎬 {uploadingMedia && uploadBanner ? `Envoi (${uploadBanner.percent ?? 0} %)...` : 'Sélectionner / Upload'}
                <input type="file" accept="video/*" className="hidden" onChange={handleVideoUpload} />
              </label>
            )}
          </div>

          {uploadBanner && (
            <div
              className={`rounded-2xl border p-3.5 text-xs space-y-2 ${
                uploadBanner.error
                  ? 'bg-red-50 border-red-200 text-red-800'
                  : 'bg-white border-[#D6AC66] text-stone-800'
              }`}
            >
              <div className="flex items-center justify-between gap-2 font-bold">
                <span className="truncate">
                  {uploadBanner.fileName}
                  {uploadBanner.sizeLabel ? ` (${uploadBanner.sizeLabel})` : ''}
                </span>
                <div className="flex items-center gap-2 shrink-0">
                  <span>{uploadBanner.error ? 'Erreur' : `${uploadBanner.percent ?? 0} %`}</span>
                  {uploadBanner.error && (
                    <button
                      type="button"
                      onClick={() => { setUploadBanner(null); setFailedUpload(null); }}
                      className="text-red-700 hover:text-red-950 font-bold px-1"
                    >
                      ✕
                    </button>
                  )}
                </div>
              </div>

              {!uploadBanner.error ? (
                <>
                  <div className="w-full h-2.5 bg-[#E8DFC9] rounded-full overflow-hidden">
                    <div
                      className="h-full bg-stone-900 transition-all duration-200"
                      style={{ width: `${Math.min(100, Math.max(0, uploadBanner.percent ?? 0))}%` }}
                    />
                  </div>
                  <p className="text-[11px] text-stone-600">{uploadBanner.stage || 'Envoi en cours...'}</p>
                </>
              ) : (
                <div className="space-y-2">
                  <p className="text-[11px] font-medium text-red-700">{uploadBanner.error}</p>
                  {failedUpload && !readOnly && (
                    <button
                      type="button"
                      onClick={retryVideoUpload}
                      disabled={uploadingMedia}
                      className="px-3 py-1.5 rounded-xl bg-stone-900 text-amber-200 text-xs font-bold shadow hover:bg-stone-800 disabled:opacity-50"
                    >
                      Relancer l'envoi
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {form.video_url ? (
            <div className="p-4 bg-white rounded-2xl border border-[#E2D5C3] space-y-4">
              <div className="flex flex-col items-center justify-center bg-stone-950/95 rounded-2xl p-4 border border-stone-800">
                <div
                  className={`relative overflow-hidden rounded-xl bg-black shadow-xl ${
                    isVerticalVideo
                      ? 'w-56 sm:w-64 aspect-[9/16]'
                      : 'w-full max-w-lg aspect-video'
                  }`}
                >
                  {loadingPreview ? (
                    <div className="w-full h-full flex items-center justify-center text-xs text-amber-200/80 px-4 text-center">
                      Chargement de l’aperçu vidéo...
                    </div>
                  ) : previewUrl ? (
                    <video
                      key={previewUrl}
                      src={`${previewUrl}#t=0.1`}
                      controls
                      preload="metadata"
                      playsInline
                      className="w-full h-full object-contain bg-black"
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-xs text-stone-400 px-4 text-center">
                      Aperçu indisponible pour ce fichier.
                    </div>
                  )}
                </div>
                <span className="mt-2.5 text-[11px] text-amber-200/90 font-medium">
                  {isVerticalVideo
                    ? 'Aperçu vertical 9:16 · Lecture et vérification du premier instant'
                    : 'Aperçu 16:9 · Lecture et vérification du contenu'}
                </span>
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-1">
                <div className="min-w-0">
                  <p className="text-xs font-bold text-stone-800 truncate">
                    📹 {getVideoFilename(form.video_url, post.id)}
                  </p>
                  {videoCacheMeta && (
                    <p className="text-[10px] text-stone-500 mt-0.5">
                      Taille : {formatBytes(videoCacheMeta.size_bytes)} · Expiration auto :{' '}
                      {new Date(videoCacheMeta.expires_at).toLocaleDateString('fr-FR')}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={handleDownloadVideo}
                  disabled={downloadingVideo || deletingVideo}
                  className="px-3 py-1.5 rounded-xl bg-stone-900 text-amber-200 text-xs font-bold shadow hover:bg-stone-800 disabled:opacity-50 shrink-0"
                >
                  {downloadingVideo ? 'Téléchargement...' : '📥 Télécharger'}
                </button>
              </div>

              {!readOnly && (
                <div className="pt-2.5 border-t border-[#E2D5C3] flex items-center justify-between gap-2">
                  <span className="text-[11px] text-stone-500">
                    Mauvais fichier ? Supprimez-le puis importez le bon.
                  </span>
                  <button
                    type="button"
                    onClick={handleDeleteVideo}
                    disabled={deletingVideo || downloadingVideo || uploadingMedia}
                    title="Supprimer la vidéo de la publication et de Cloudflare R2"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-red-50 text-red-700 border border-red-200 text-xs font-bold hover:bg-red-100 disabled:opacity-50 shrink-0"
                  >
                    <span aria-hidden="true">🗑️</span>
                    <span>{deletingVideo ? 'Suppression Cloudflare...' : 'Supprimer la vidéo'}</span>
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="rounded-2xl border border-dashed border-[#D6AC66] bg-white/70 p-6 flex flex-col items-center justify-center text-center space-y-2">
              <div
                className={`border border-[#E2D5C3] bg-[#F4EFE6] rounded-xl flex items-center justify-center text-stone-400 text-[11px] font-medium ${
                  isVerticalVideo ? 'w-24 aspect-[9/16]' : 'w-36 aspect-video'
                }`}
              >
                {isVerticalVideo ? '9:16' : '16:9'}
              </div>
              <p className="text-xs text-stone-500 italic">
                {readOnly
                  ? 'Aucune vidéo disponible (fichier archivé ou purgé après publication).'
                  : 'Aucune vidéo liée pour le moment. Importez un fichier pour voir l’aperçu et la lire avant publication.'}
              </p>
            </div>
          )}
        </section>
      )}

      {/* Slides du carrousel */}
      {isCarrousel && (
        <section className="space-y-3 p-4 bg-[#F4EFE6]/70 rounded-2xl border border-[#E2D5C3]">
          <div className="flex items-center justify-between">
            <label className="text-xs font-bold uppercase tracking-wider text-stone-800">Slides du Carrousel</label>
            {!readOnly && (
              <button onClick={addSlide} type="button" className="px-3 py-1 bg-stone-900 text-amber-200 text-xs font-bold rounded-lg">
                + Ajouter un slide
              </button>
            )}
          </div>
          {form.slides.map((slideText, idx) => (
            <div key={idx} className="flex gap-2 items-center">
              <span className="text-xs font-bold text-stone-500 w-16">Slide {idx + 1}</span>
              <input
                type="text"
                value={slideText}
                disabled={readOnly}
                onChange={(e) => updateSlide(idx, e.target.value)}
                placeholder={`Contenu du slide ${idx + 1}...`}
                className={inputClass}
              />
              {!readOnly && form.slides.length > 1 && (
                <button onClick={() => removeSlide(idx)} type="button" className="text-red-600 font-bold px-2 hover:bg-red-50 rounded">
                  ✕
                </button>
              )}
            </div>
          ))}
        </section>
      )}

      {/* Découpe en shorts : disponible pour toute « Vidéo long format » de l'espace */}
      {post.format === 'Vidéo long format' && (
        <ShortsPanel
          postId={post.id}
          hasVideo={Boolean(form.video_url)}
          canEdit={canEditDay && !readOnly}
          notify={notify}
          onFinished={onRefresh}
        />
      )}

      {/* Script de vidéo */}
      {isVideo && (
        <section className="space-y-3 p-4 bg-[#F4EFE6]/70 rounded-2xl border border-[#E2D5C3]">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <label className="text-xs font-bold uppercase tracking-wider text-stone-800">Script de la vidéo (À lire)</label>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => downloadScript('pdf')}
                className="px-3 py-1.5 bg-red-700 text-white text-xs font-bold rounded-xl shadow hover:bg-red-800"
              >
                📥 PDF
              </button>
              <button
                type="button"
                onClick={() => downloadScript('docx')}
                className="px-3 py-1.5 bg-blue-700 text-white text-xs font-bold rounded-xl shadow hover:bg-blue-800"
              >
                📥 Word
              </button>
              <button
                type="button"
                onClick={() => onCopyText(form.script, 'Script')}
                disabled={!form.script?.trim()}
                className="px-3 py-1.5 bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 text-xs font-bold rounded-xl hover:bg-[#E8DFC9] disabled:opacity-50"
              >
                📋 Copier
              </button>
            </div>
          </div>
          <textarea
            rows={4}
            value={form.script}
            disabled={readOnly}
            onChange={(e) => set('script', e.target.value)}
            placeholder="Rédigez ou générez le script complet..."
            className={inputClass}
          />
        </section>
      )}

      {/* Légende : bloc de contrôle propre, rédigée à partir du script (ou du brief), avec progression et journal */}
      <ReviewBlock
        label="Légende à publier"
        value={form.caption}
        onChange={(v) => set('caption', v)}
        disabled={readOnly}
        rows={5}
        maxLength={2200}
        counter={`${form.caption.length} / 2200 caractères`}
        onCopy={() => onCopyText(form.caption, 'Légende')}
        extra={null}
      />
      {!readOnly && (
        <div className="-mt-4 px-1">
          <ContentProgressPanel
            postId={post.id}
            hasScript={hasScript}
            onBeforeRun={save}
            onDone={(caption) => set('caption', caption)}
            notify={notify}
          />
        </div>
      )}

      {/* Prompt image : affiché pour les contenus image */}
      {!isVideo && (
        <ReviewBlock
          label="Prompt image"
          value={form.image_prompt}
          onChange={(v) => set('image_prompt', v)}
          disabled={readOnly}
          rows={3}
          mono
          maxLength={4000}
          onCopy={() => onCopyText(form.image_prompt, 'Prompt')}
          extra={(
            <button
              onClick={onGeneratePrompt}
              disabled={busy || readOnly}
              type="button"
              className="bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 text-xs font-bold px-3 py-1.5 rounded-xl hover:bg-[#E8DFC9] disabled:opacity-50"
            >
              Suggérer 💡
            </button>
          )}
        />
      )}

      {/* Prompt miniature : bloc de contrôle séparé, y compris pour les shorts issus d'une extraction */}
      {showThumbnailPrompt && (
        <ReviewBlock
          label="Prompt miniature"
          value={form.thumbnail_prompt}
          onChange={(v) => set('thumbnail_prompt', v)}
          disabled={readOnly}
          rows={3}
          mono
          maxLength={4000}
          onCopy={() => onCopyText(form.thumbnail_prompt, 'Prompt miniature')}
          extra={(
            <button
              onClick={onGeneratePrompt}
              disabled={busy || readOnly}
              type="button"
              className="bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 text-xs font-bold px-3 py-1.5 rounded-xl hover:bg-[#E8DFC9] disabled:opacity-50"
            >
              Suggérer 💡
            </button>
          )}
        />
      )}

      {/* Tags */}
      <section className="space-y-2">
        <label className="block text-xs font-bold uppercase tracking-wider text-stone-600">
          Tags ({form.tags.length} / {MAX_TAGS})
        </label>
        <div className="flex flex-wrap gap-2">
          {form.tags.map((tag) => (
            <span
              key={tag}
              className="inline-flex items-center gap-1.5 text-[11px] font-bold px-2.5 py-1 rounded-full bg-amber-100 text-amber-900 border border-amber-200"
            >
              {tag}
              {!readOnly && (
                <button onClick={() => removeTag(tag)} type="button" className="text-amber-700 hover:text-red-600">
                  ×
                </button>
              )}
            </span>
          ))}
        </div>
        {!readOnly && (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-2">
              {SUGGESTED_TAGS.map((t) => (
                <button
                  key={t}
                  onClick={() => addTag(t)}
                  type="button"
                  className="text-[11px] font-bold px-2.5 py-1 rounded-full bg-[#F4EFE6] border border-[#E2D5C3] text-stone-700 hover:bg-[#E8DFC9]"
                >
                  + {t}
                </button>
              ))}
            </div>
            <input
              type="text"
              value={tagInput}
              onChange={(e) => setTagInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addTag(tagInput);
                  setTagInput('');
                }
              }}
              placeholder="Ajouter un tag puis Entrée..."
              className={inputClass}
            />
          </div>
        )}
      </section>

      {/* Premier commentaire */}
      <section className="space-y-2">
        <label className="block text-xs font-bold uppercase tracking-wider text-stone-600">Premier commentaire sous le post</label>
        <textarea
          rows={2}
          value={form.first_comment}
          disabled={readOnly}
          maxLength={2200}
          onChange={(e) => set('first_comment', e.target.value)}
          placeholder="Ex. : Dites-moi en commentaire si ce sujet résonne avec vous ✨"
          className={inputClass}
        />
      </section>

      {/* Actions */}
      {!readOnly && (
        <section className="border-t border-[#E2D5C3] pt-4 flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <label className="block text-xs font-bold uppercase tracking-wider text-stone-600">
              Date de programmation ({ownerTimezone || 'Europe/Paris'})
            </label>
            <input
              type="datetime-local"
              value={scheduleAt}
              onChange={(e) => setScheduleAt(e.target.value)}
              disabled={needsReview}
              className="bg-[#F4EFE6] border border-[#E2D5C3] rounded-xl p-2.5 text-xs font-bold text-stone-800 focus:outline-none disabled:opacity-50"
            />
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {canDelete && (
              <button
                onClick={onDelete}
                disabled={busy}
                type="button"
                className="px-4 py-2.5 rounded-xl bg-red-50 text-red-700 border border-red-200 text-xs font-bold whitespace-nowrap"
              >
                Supprimer
              </button>
            )}
            <button
              onClick={onSave}
              disabled={busy}
              type="button"
              className="px-4 py-2.5 rounded-xl bg-[#F4EFE6] border border-[#E2D5C3] text-stone-800 text-xs font-bold hover:bg-[#E8DFC9] whitespace-nowrap"
            >
              Enregistrer
            </button>
            {post.status === 'programme' ? (
              <button
                onClick={onCancelSchedule}
                disabled={busy}
                type="button"
                className="px-4 py-2.5 rounded-xl bg-red-100 text-red-700 text-xs font-bold whitespace-nowrap"
              >
                Annuler programmation
              </button>
            ) : (
              <>
                <button
                  onClick={onPublishNow}
                  disabled={busy || needsReview || publishTrack?.state === 'running'}
                  type="button"
                  title={needsReview ? 'Validez le contenu avant de publier' : undefined}
                  className="px-4 py-2.5 rounded-xl bg-emerald-700 text-white text-xs font-bold shadow hover:bg-emerald-800 whitespace-nowrap disabled:opacity-50"
                >
                  Publier maintenant
                </button>
                <button
                  onClick={onSchedule}
                  disabled={busy || needsReview}
                  type="button"
                  title={needsReview ? 'Validez le contenu avant de programmer' : undefined}
                  className="px-4 py-2.5 rounded-xl bg-stone-900 text-amber-200 text-xs font-bold shadow hover:bg-stone-800 whitespace-nowrap disabled:opacity-50"
                >
                  Programmer
                </button>
              </>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
