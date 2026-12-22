import { notFound } from 'next/navigation';
import { DocsBody, DocsDescription, DocsPage, DocsTitle, EditOnGitHub } from 'fumadocs-ui/layouts/docs/page';
import { SiteFooter } from '@/components/site-footer';
import { DocsContainer } from '@/components/docs-container';
import { source } from '@/lib/source';
import { getMDXComponents } from '@/mdx-components';
import { repository } from '@/lib/site';
import { socialImagePath, socialMetadata } from '@/lib/social';

export default async function Page({ params }: { params: Promise<{ slug?: string[] }> }) {
  const { slug } = await params;
  const page = source.getPage(slug);
  if (!page) notFound();
  const MDX = page.data.body;
  return <DocsPage id="main-content" tabIndex={-1} toc={page.data.toc} full={page.data.full} slots={{ container: DocsContainer }} footer={{ className: 'page-nav', children: <SiteFooter /> }}>
    <DocsTitle>{page.data.title}</DocsTitle>
    <DocsDescription>{page.data.description}</DocsDescription>
    <DocsBody><MDX components={getMDXComponents()} /></DocsBody>
    <EditOnGitHub className="edit-on-github" href={`${repository}/edit/main/apps/docs/content/docs/${page.path}`} />
  </DocsPage>;
}

export function generateStaticParams() { return source.generateParams(); }
export async function generateMetadata({ params }: { params: Promise<{ slug?: string[] }> }) {
  const page = source.getPage((await params).slug);
  if (!page) notFound();
  return {
    title: page.data.title,
    description: page.data.description,
    ...socialMetadata({
      title: page.data.title, description: page.data.description ?? '',
      path: `${page.url}/`, imagePath: socialImagePath(page.slugs),
    }),
  };
}
