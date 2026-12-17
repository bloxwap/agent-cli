'use client';

import { HomeLayout as FumadocsHomeLayout } from 'fumadocs-ui/layouts/home';
import type { ComponentProps, ReactNode } from 'react';
import { baseOptions } from '@/lib/layout.shared';

function Container({ className, ref: _ref, ...props }: ComponentProps<'main'>) {
  return <div
    id="nd-home-layout"
    {...props}
    className={['flex flex-1 flex-col [--fd-layout-width:1400px]', className].filter(Boolean).join(' ')}
  />;
}

const slots = { container: Container } as const;

export function HomeLayout({ children }: { children: ReactNode }) {
  return <FumadocsHomeLayout {...baseOptions()} slots={slots}>{children}</FumadocsHomeLayout>;
}
