'use client';

import { useRef } from 'react';
import { useStaticSearch } from 'fumadocs-core/search/client/orama-static';
import {
  SearchDialog, SearchDialogClose, SearchDialogContent, SearchDialogHeader,
  SearchDialogIcon, SearchDialogInput, SearchDialogList, SearchDialogOverlay,
  type SharedProps,
} from 'fumadocs-ui/components/dialog/search';
import { Alert, EmptyState } from '@bloxwap/hig/react/status';
import { assetUrl } from '@/lib/site';

/** No-results state; the static index needs no retry, so it points at commands and the plain page list instead. */
function NoResults() {
  return <div className="search-state" role="status">
    <EmptyState title="No matching pages" description="Try a command such as order or run, an error code, or a topic such as custody." />
  </div>;
}

export default function StaticSearch(props: SharedProps) {
  const openerRef = useRef<HTMLElement | null>(null);
  const { search, onSearchChange, isLoading, data, error } = useStaticSearch({
    from: assetUrl('/search.json'),
  });
  return (
    <SearchDialog search={search} onSearchChange={onSearchChange} isLoading={isLoading} data={data} {...props}>
      <SearchDialogOverlay />
      <SearchDialogContent
        className="search-dialog"
        onOpenAutoFocus={() => {
          openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }}
        onCloseAutoFocus={(event) => {
          const opener = openerRef.current;
          openerRef.current = null;
          if (opener && opener !== document.body && opener.isConnected) {
            event.preventDefault();
            opener.focus();
          }
        }}
      >
        <SearchDialogHeader className="search-header">
          <SearchDialogIcon />
          <SearchDialogInput aria-label="Search documentation" />
          <SearchDialogClose />
        </SearchDialogHeader>
        <span role="status" className="hig-sr-only">{isLoading ? 'Searching documentation...' : ''}</span>
        {error
          ? <div className="search-state">
            <Alert title="Search is unavailable" severity="error">
              <p>Use the documentation navigation, or open <a className="hig-link" href={assetUrl('/llms.txt')}>llms.txt</a> for a plain list of pages.</p>
            </Alert>
          </div>
          : <SearchDialogList className="search-results" items={data?.items ?? null} Empty={NoResults} />}
      </SearchDialogContent>
    </SearchDialog>
  );
}
