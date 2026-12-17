'use client';

import { Link as LinkIcon } from 'lucide-react';
import { useCallback, type ComponentProps } from 'react';
import { CopyButton } from './copy-button';

type HeadingProps = ComponentProps<'h2'> & {
  as?: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
};

export function DocsHeading({ as, ...props }: HeadingProps) {
  const As = as ?? 'h1';
  const getText = useCallback(() => {
    const url = new URL(window.location.href);
    url.hash = props.id ?? '';
    return url.href;
  }, [props.id]);

  if (!props.id) return <As {...props} />;
  return <As
    {...props}
    className={['group/heading flex scroll-m-28 flex-row items-center gap-1', props.className].filter(Boolean).join(' ')}
  >
    <a data-card="" href={`#${props.id}`}>{props.children}</a>
    <CopyButton
      text={getText}
      label="Copy anchor link"
      copiedMessage="Anchor link copied to clipboard."
      failureMessage="Could not copy. Copy the link from your browser's address bar."
      icon={<LinkIcon aria-hidden="true" />}
    />
  </As>;
}
