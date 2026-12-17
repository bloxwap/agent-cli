import defaults from 'fumadocs-ui/mdx';
import type { MDXComponents } from 'mdx/types';
import type { ComponentProps } from 'react';
import { Callout } from '@/components/callout';
import { DocsCodeBlock } from '@/components/docs-code-block';
import { DocsHeading } from '@/components/docs-heading';

export function getMDXComponents(components?: MDXComponents): MDXComponents {
  return {
    ...defaults,
    pre: DocsCodeBlock,
    h1: (props) => <DocsHeading as="h1" {...props} />,
    h2: (props) => <DocsHeading as="h2" {...props} />,
    h3: (props) => <DocsHeading as="h3" {...props} />,
    h4: (props) => <DocsHeading as="h4" {...props} />,
    h5: (props) => <DocsHeading as="h5" {...props} />,
    h6: (props) => <DocsHeading as="h6" {...props} />,
    table: (props: ComponentProps<'table'>) => (
      <div className="docs-table-scroll prose-no-margin" role="region" aria-label="Scrollable table" tabIndex={0}>
        <table {...props} />
      </div>
    ),
    Callout,
    ...components,
  };
}
export const useMDXComponents = getMDXComponents;
