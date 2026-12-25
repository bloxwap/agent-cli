import { DocsLayout } from 'fumadocs-ui/layouts/docs';
import type { ReactNode } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { assetUrl, hubUrl, privacyUrl } from '@/lib/site';
import { baseOptions } from '@/lib/layout.shared';
import { source } from '@/lib/source';

export default function Layout({ children }: { children: ReactNode }) {
  const { links: _links, ...options } = baseOptions();
  return <DocsLayout {...options} tree={source.getPageTree()} sidebar={{
    defaultOpenLevel: 1,
    footer: <div className="docs-sidebar-footer">
      <a href="https://bloxwap.app" className="docs-app-link">Open Bloxwap <ArrowUpRight className="size-4" aria-hidden="true" /></a>
      <div className="docs-sidebar-links">
        <a href={hubUrl}>Bloxwap</a>
        <a href={privacyUrl}>Privacy</a>
        <a href={assetUrl('/llms.txt')}>llms.txt</a>
      </div>
    </div>,
  }}>{children}</DocsLayout>;
}
