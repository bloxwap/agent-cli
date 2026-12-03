'use client';

import { RootProvider } from 'fumadocs-ui/provider/next';
import { lazy, type ReactNode } from 'react';

const StaticSearch = lazy(() => import('./search'));
const theme = { forcedTheme: 'dark' } as const;
const search = { SearchDialog: StaticSearch, preload: false } as const;

export function Provider({ children }: { children: ReactNode }) {
  return <RootProvider theme={theme} search={search}>{children}</RootProvider>;
}
