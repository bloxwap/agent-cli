'use client';

import { CodeBlock, Pre, type CodeBlockProps } from 'fumadocs-ui/components/codeblock';
import { useCallback, useRef } from 'react';
import { CopyButton } from './copy-button';

export function DocsCodeBlock(props: CodeBlockProps) {
  const containerRef = useRef<HTMLElement | null>(null);
  const getText = useCallback(() => {
    const pre = containerRef.current?.getElementsByTagName('pre').item(0);
    if (!pre) return '';
    const clone = pre.cloneNode(true) as HTMLPreElement;
    clone.querySelectorAll('.nd-copy-ignore').forEach((node) => node.replaceWith('\n'));
    return clone.textContent ?? '';
  }, []);
  const allowCopy = props.allowCopy !== false && props.allowCopy !== 'false';

  return <CodeBlock
    ref={containerRef}
    {...props}
    viewportProps={{ role: 'region', 'aria-label': 'Code sample', ...props.viewportProps }}
    Actions={props.Actions ?? (({ className }) => <div className={`empty:hidden${className ? ` ${className}` : ''}`}>
      {allowCopy && <CopyButton text={getText} label="Copy code" />}
    </div>)}
  >
    <Pre>{props.children}</Pre>
  </CodeBlock>;
}
