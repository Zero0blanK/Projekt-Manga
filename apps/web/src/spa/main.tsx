import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { configureApiClient } from '@projekt-manga/api-client';
import { applyRuntimeApiBaseUrl } from '@/lib/api-config';
import { AppShell } from '@/components/app-shell';
import { QueryProvider } from '@/components/query-provider';
import { CoverPrivacyProvider } from '@/components/discover/cover-privacy-provider';
import { SpaRouter } from './routes';

// Configure runtime API base URL synchronously before any component mounts or fetches.
// In the static desktop SPA, always default to same-origin `/api` rather than `localhost:4000`.
applyRuntimeApiBaseUrl();
if (typeof window !== 'undefined') {
  const desktopBase = (window as unknown as { desktop?: { apiBaseUrl?: string } }).desktop
    ?.apiBaseUrl;
  if (!desktopBase) {
    configureApiClient({ baseUrl: '/api' });
  }
}

// Bundled local fonts (identical to apps/web/src/app/layout.tsx).
import '@fontsource-variable/dm-sans';
import '@fontsource/dm-mono/400.css';
import '@fontsource/dm-mono/500.css';
import '@fontsource-variable/space-grotesk';
import '@fontsource-variable/inter';
import '@fontsource/atkinson-hyperlegible/400.css';
import '@fontsource/atkinson-hyperlegible/700.css';
import 'lenis/dist/lenis.css';
import '@/styles.css';

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(
    <StrictMode>
      <QueryProvider>
        <CoverPrivacyProvider>
          <AppShell>
            <SpaRouter />
          </AppShell>
        </CoverPrivacyProvider>
      </QueryProvider>
    </StrictMode>,
  );
}
