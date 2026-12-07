'use client';

import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { IconButton } from '@bloxwap/hig/react/button';

/** A HIG icon button that copies `text`, with a check mark and a screen-reader status on success. */
export function CopyButton({ text, label, copiedMessage = 'Code copied to clipboard.' }: {
  text: string;
  label: string;
  copiedMessage?: string;
}) {
  const pending = useRef(false);
  const [state, setState] = useState<'idle' | 'ok' | 'failed'>('idle');

  useEffect(() => {
    setState('idle');
  }, [text]);

  useEffect(() => {
    if (state === 'idle') return;
    const timer = window.setTimeout(() => setState('idle'), state === 'ok' ? 2000 : 5000);
    return () => window.clearTimeout(timer);
  }, [state]);

  async function copy() {
    if (pending.current) return;
    pending.current = true;
    try {
      await navigator.clipboard.writeText(text);
      setState('ok');
    } catch {
      setState('failed');
    } finally {
      pending.current = false;
    }
  }

  return <>
    <IconButton
      intent="ghost"
      className="copy-btn"
      label={label}
      data-shape="icon"
      data-state={state}
      title={state === 'ok' ? 'Copied!' : label}
      onClick={copy}
    >
      {state === 'ok' ? <Check /> : <Copy />}
    </IconButton>
    <span role="status" className={state === 'failed' ? 'copy-feedback' : 'hig-sr-only'}>
      {state === 'ok' ? copiedMessage : state === 'failed' ? 'Could not copy. Select the code to copy it manually.' : ''}
    </span>
  </>;
}
