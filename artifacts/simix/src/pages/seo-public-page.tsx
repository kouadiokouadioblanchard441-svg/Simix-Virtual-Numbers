import { SeoMeta } from "@/components/seo/SeoMeta";
import { SimixLogo } from "@/components/simix-logo";
import publicPages from "../../../api-server/src/routes/seo-public-pages.json";

type PublicPage = {
  path: string;
  title: string;
  description: string;
  heading: string;
  summary: string;
  sections: Array<{ title: string; text: string }>;
  faqs?: Array<{ question: string; answer: string }>;
  links: Array<{ label: string; href: string }>;
};

const seoPages = publicPages as PublicPage[];
export const marketingSeoPaths = new Set([
  "/numero-virtuel-whatsapp",
  "/numero-virtuel-telegram",
  "/numero-virtuel-cote-divoire",
  "/numero-virtuel-senegal",
  "/faq",
]);

export function SeoPublicPage({ path }: { path: string }) {
  const page = seoPages.find((item) => item.path === path);
  if (!page) return null;

  return (
    <div className="min-h-screen bg-[#09090B] text-white">
      <SeoMeta title={page.title} description={page.description} path={page.path} />
      <header className="border-b border-zinc-800 bg-black/70">
        <nav aria-label="Navigation principale" className="mx-auto flex max-w-5xl items-center justify-between gap-4 px-5 py-4">
          <a href="/" aria-label="Accueil Simix">
            <SimixLogo size={32} />
          </a>
          <div className="flex items-center gap-4 text-sm">
            <a href="/faq" className="text-zinc-300 hover:text-white">FAQ</a>
            <a href="/login" className="text-zinc-300 hover:text-white">Connexion</a>
            <a href="/register" className="rounded-lg bg-violet-700 px-4 py-2 font-semibold text-white hover:bg-violet-600">Créer un compte</a>
          </div>
        </nav>
      </header>

      <main className="mx-auto max-w-4xl px-5 py-12 sm:py-16">
        <article>
          <p className="mb-4 text-sm font-semibold uppercase tracking-widest text-violet-300">Simix · Numéros virtuels</p>
          <h1 className="text-3xl font-bold tracking-tight sm:text-5xl">{page.heading}</h1>
          <p className="mt-6 max-w-3xl text-lg leading-8 text-zinc-300">{page.summary}</p>

          <div className="mt-10 space-y-8">
            {page.sections.map((section) => (
              <section key={section.title}>
                <h2 className="text-xl font-semibold sm:text-2xl">{section.title}</h2>
                <p className="mt-3 leading-7 text-zinc-300">{section.text}</p>
              </section>
            ))}
          </div>

          {page.faqs?.length ? (
            <section className="mt-12" aria-labelledby="faq-heading">
              <h2 id="faq-heading" className="text-2xl font-bold">Questions fréquentes</h2>
              <div className="mt-5 space-y-5">
                {page.faqs.map((faq) => (
                  <article key={faq.question} className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-5">
                    <h3 className="font-semibold">{faq.question}</h3>
                    <p className="mt-2 leading-7 text-zinc-300">{faq.answer}</p>
                  </article>
                ))}
              </div>
            </section>
          ) : null}
        </article>

        <section className="mt-12 rounded-2xl border border-violet-800/40 bg-violet-950/30 p-6 sm:p-8">
          <h2 className="text-2xl font-bold">Prêt à consulter le catalogue ?</h2>
          <p className="mt-3 leading-7 text-zinc-300">
            Créez un compte pour vérifier les numéros et les moyens de paiement réellement disponibles. Aucun achat n’est déclenché par l’inscription.
          </p>
          <a href="/register" className="mt-5 inline-flex rounded-lg bg-violet-700 px-5 py-3 font-semibold text-white hover:bg-violet-600">
            Créer un compte Simix
          </a>
        </section>

        <nav aria-label="Pages Simix" className="mt-12 border-t border-zinc-800 pt-6">
          <ul className="flex flex-wrap gap-x-5 gap-y-3 text-sm text-violet-300">
            {page.links.map((link) => (
              <li key={`${link.href}-${link.label}`}><a className="underline underline-offset-4 hover:text-violet-200" href={link.href}>{link.label}</a></li>
            ))}
          </ul>
        </nav>
      </main>
    </div>
  );
}
