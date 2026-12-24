import localFont from 'next/font/local';
import './fonts-italic';

// Selective Latin variable faces from the installed @bloxwap/font package.
// Avoids bundling 11+ MB of unused CJK/Arabic/Hebrew/Cyrillic/Greek companion WOFF2s
// and shrinks first-load preloaded fonts from 593 KB to 351 KB (-40.8%).
export const BloxwapSans = localFont({
  src: [
    {
      path: '../../../node_modules/@bloxwap/font/fonts/BloxwapSans/BloxwapSans-Variable.latin.woff2',
      weight: '100 900',
    },
  ],
  variable: '--font-bloxwap-sans',
  display: 'swap',
  adjustFontFallback: false,
  fallback: ['ui-rounded', 'system-ui', 'sans-serif'],
});

export const BloxwapMono = localFont({
  src: [
    {
      path: '../../../node_modules/@bloxwap/font/fonts/BloxwapMono/BloxwapMono-Variable.latin.woff2',
      weight: '100 900',
    },
  ],
  variable: '--font-bloxwap-mono',
  display: 'swap',
  adjustFontFallback: false,
  fallback: [
    'Bloxwap Mono Symbols',
    'ui-monospace',
    'SFMono-Regular',
    'Menlo',
    'monospace',
  ],
});
