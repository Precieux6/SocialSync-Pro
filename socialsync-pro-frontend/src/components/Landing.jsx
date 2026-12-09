// socialsync-pro-frontend/src/components/Landing.jsx
import React from 'react';

const FEATURES = [
  {
    title: 'Calendrier éditorial',
    text: 'Planifiez vos publications sur plusieurs semaines, avec un thème par semaine et une thématique par jour.',
  },
  {
    title: 'Rédaction assistée',
    text: 'Légendes, prompts visuels et scripts rédigés avec la clé Claude de votre espace, dans le ton de votre calendrier de référence.',
  },
  {
    title: 'Publication multi-réseaux',
    text: "Instagram, Facebook, YouTube et TikTok à partir d'un même contenu. Chaque publication reste en brouillon jusqu'à votre validation.",
  },
  {
    title: 'Vidéos et shorts',
    text: 'Déposez vos vidéos, préparez les scripts à lire, et créez des shorts à partir d\'une vidéo longue, à valider avant publication.',
  },
  {
    title: 'Statistiques et commentaires',
    text: 'Suivez les résultats de vos comptes et consultez les commentaires reçus, par réseau.',
  },
  {
    title: 'Équipe et droits',
    text: 'Propriétaire, éditeur, community manager, relecteur ou client : chacun accède à ce dont il a besoin, et rien de plus.',
  },
];

const LINK = 'underline underline-offset-2 hover:text-stone-900';

export default function Landing({ onLogin }) {
  return (
    <div className="min-h-screen bg-[#FAF7F2] text-stone-900 font-sans flex flex-col">
      <header className="w-full max-w-5xl mx-auto flex items-center justify-between p-6">
        <div className="flex items-center gap-3">
          <img src="/logo-social-sync-pro.png" alt="SocialSync Pro" className="w-10 h-10 object-contain" />
          <span className="font-serif font-bold tracking-wide">SOCIALSYNC PRO</span>
        </div>
        <button
          type="button"
          onClick={onLogin}
          className="px-4 py-2 rounded-xl bg-stone-900 text-amber-200 text-xs font-bold shadow hover:bg-stone-800"
        >
          Se connecter
        </button>
      </header>

      <main className="w-full max-w-5xl mx-auto px-6 py-12 space-y-16 flex-1">
        <section className="space-y-5 max-w-2xl">
          <p className="text-[11px] font-bold uppercase tracking-widest text-gold-700">
            Studio éditorial multi-plateformes
          </p>
          <h1 className="font-serif text-4xl leading-tight">
            Planifiez, rédigez et publiez vos contenus sur tous vos réseaux, depuis un seul espace.
          </h1>
          <p className="text-sm text-stone-700 leading-relaxed">
            SocialSync Pro aide les créateurs, les community managers et les petites équipes à organiser leur ligne éditoriale,
            à produire les textes et les visuels, puis à publier sur Instagram, Facebook, YouTube et TikTok.
            Rien n'est publié sans votre validation.
          </p>
          <button
            type="button"
            onClick={onLogin}
            className="px-5 py-3 rounded-2xl bg-stone-900 text-amber-200 text-xs font-bold shadow-md uppercase tracking-wider hover:bg-stone-800"
          >
            Accéder à mon espace
          </button>
        </section>

        <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {FEATURES.map((f) => (
            <div key={f.title} className="bg-white border border-[#E2D5C3] rounded-2xl p-5 space-y-2">
              <h2 className="font-serif font-bold text-sm">{f.title}</h2>
              <p className="text-xs text-stone-700 leading-relaxed">{f.text}</p>
            </div>
          ))}
        </section>

        <section className="space-y-3 max-w-2xl">
          <h2 className="font-serif font-bold text-lg">Réseaux connectés</h2>
          <p className="text-sm text-stone-700 leading-relaxed">
            Vous reliez vos propres comptes, avec votre autorisation, depuis l'écran de connexion de chaque réseau.
            Vous pouvez retirer cette autorisation à tout moment, depuis SocialSync Pro ou depuis le réseau concerné.
          </p>
        </section>
      </main>

      <footer className="border-t border-[#E2D5C3] bg-[#F4EFE6]">
        <div className="w-full max-w-5xl mx-auto px-6 py-6 space-y-3 text-xs text-stone-700">
          <nav className="flex flex-wrap gap-x-5 gap-y-2">
            <a className={LINK} href="/cgu.html" target="_blank" rel="noreferrer">Conditions générales d'utilisation</a>
            <a className={LINK} href="/confidentialite.html" target="_blank" rel="noreferrer">Politique de confidentialité</a>
            <a className={LINK} href="/mentions-legales.html" target="_blank" rel="noreferrer">Mentions légales</a>
            <a className={LINK} href="mailto:tossouprecieux29@gmail.com">Contact</a>
          </nav>
          <p className="text-[11px] text-stone-500">
            Éditeur : Précieux Trésor TOSSOU, exploitant sous la dénomination WINNER COMMUNICATION, Abomey-Calavi, Bénin.
          </p>
        </div>
      </footer>
    </div>
  );
}
