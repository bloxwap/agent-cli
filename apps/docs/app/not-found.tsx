import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowRight } from 'lucide-react';
import { HomeLayout } from '@/components/home-layout';
import { SiteFooter } from '@/components/site-footer';
import { assetUrl } from '@/lib/site';

export const metadata: Metadata = {
  title: 'Page not found',
  description: 'The requested documentation page does not exist. Open the documentation or use one of the site indexes.',
  robots: { index: false },
  alternates: null,
  openGraph: null,
  twitter: null,
};

const RESOURCES: [string, string][] = [
  ['Home', '/'],
  ['Documentation', '/docs/'],
  ['llms.txt', '/llms.txt'],
  ['Sitemap', '/sitemap.xml'],
  ['Markdown version of this error', '/404.md'],
];

export default function NotFound() {
  return <HomeLayout>
    <main id="main-content" className="not-found" tabIndex={-1}>
      <link rel="alternate" type="text/markdown" href={assetUrl('/404.md')} />
      <p className="eyebrow">404 / PAGE NOT FOUND</p>
      <h1>That page is missing.</h1>
      <p>The page you requested does not exist on this site. It may have moved, or the URL may be wrong. Head back to the documentation to find your next step, or use one of the machine-readable indexes below.</p>
      <Link href="/docs/" className="hig-button" data-intent="primary">Open documentation <ArrowRight aria-hidden="true" /></Link>
      <nav className="not-found-links" aria-label="Site indexes">
        {RESOURCES.map(([label, href]) => <a key={href} href={assetUrl(href)}>{label}</a>)}
      </nav>
    </main>
    <SiteFooter />
  </HomeLayout>;
}
