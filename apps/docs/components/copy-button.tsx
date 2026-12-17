'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, CircleAlert, Copy } from 'lucide-react';
import { IconButton } from '@bloxwap/hig/react/button';

/** A HIG icon button that copies `text`, with visual and screen-reader feedback. */
export function CopyButton({ text, label, copiedMessage = 'Code copied to clipboard.', failureMessage = 'Could not copy. Select the code to copy it manually.', icon = <Copy /> }: {
  text: string | (() => string);
  label: string;
  copiedMessage?: string;
  failureMessage?: string;
  icon?: ReactNode;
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
      await navigator.clipboard.writeText(typeof text === 'function' ? text() : text);
      setState('ok');
    } catch {
      setState('failed');
    } finally {
      pending.current = false;
    }
  }

  return <span className="copy-control">
    <IconButton
      intent="ghost"
      className="copy-btn"
      label={label}
      data-shape="icon"
      data-state={state}
      title={state === 'ok' ? 'Copied!' : state === 'failed' ? failureMessage : label}
      onClick={copy}
    >
      {state === 'ok' ? <Check /> : state === 'failed' ? <CircleAlert /> : icon}
    </IconButton>
    <span role="status" className={state === 'failed' ? 'copy-feedback' : 'hig-sr-only'}>
      {state === 'ok' ? copiedMessage : state === 'failed' ? failureMessage : ''}
    </span>
  </span>;
}
