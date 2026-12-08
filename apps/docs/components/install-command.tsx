'use client';

import { useId, useState } from 'react';
import { CopyButton } from './copy-button';

export const PACKAGE = '@bloxwap/agent-cli';

const managers = [
  { name: 'bun', command: `bun add -g ${PACKAGE}` },
  { name: 'npm', command: `npm install -g ${PACKAGE}` },
  { name: 'pnpm', command: `pnpm add -g ${PACKAGE}` },
  { name: 'yarn', command: `yarn global add ${PACKAGE}` },
];

/** Package-manager tabs and a copyable install command (matching the font and sfx landing pages). */
export function InstallCommand() {
  const id = useId();
  const [selected, setSelected] = useState(0);
  const { command } = managers[selected]!;

  return <div className="package-install">
    <div className="seg seg--mono" role="tablist" aria-label="Package manager">
      {managers.map(({ name }, index) => <button
        key={name}
        type="button"
        role="tab"
        id={`${id}-tab-${index}`}
        aria-controls={`${id}-command`}
        aria-selected={selected === index}
        tabIndex={selected === index ? 0 : -1}
        onClick={() => setSelected(index)}
        onKeyDown={(event) => {
          let next: number;
          if (event.key === 'ArrowRight') next = (index + 1) % managers.length;
          else if (event.key === 'ArrowLeft') next = (index + managers.length - 1) % managers.length;
          else if (event.key === 'Home') next = 0;
          else if (event.key === 'End') next = managers.length - 1;
          else return;
          event.preventDefault();
          setSelected(next);
          document.getElementById(`${id}-tab-${next}`)?.focus();
        }}
      >{name}</button>)}
    </div>
    <div className="install-command" role="tabpanel" id={`${id}-command`} aria-labelledby={`${id}-tab-${selected}`} tabIndex={0}>
      <span className="install-prompt" aria-hidden="true">$</span>
      <code>{command}</code>
      <CopyButton text={command} label="Copy install command" copiedMessage="Command copied to clipboard." />
    </div>
    <p className="install-platforms">Node.js 22.12+ · Bun · MIT</p>
  </div>;
}
