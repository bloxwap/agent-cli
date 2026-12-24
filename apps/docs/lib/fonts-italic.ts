import localFont from 'next/font/local';

// Separate module so Next.js 15+ merges the italic faces into the same BloxwapSans/BloxwapMono
// families without preloading italics on pages that render no italic text.
const BloxwapSans = localFont({
  src: [
    {
      path: '../../../node_modules/@bloxwap/font/fonts/BloxwapSans/BloxwapSans-Italic-Variable.latin.woff2',
      weight: '100 900',
      style: 'italic',
    },
  ],
  display: 'swap',
  preload: false,
  adjustFontFallback: false,
});

const BloxwapMono = localFont({
  src: [
    {
      path: '../../../node_modules/@bloxwap/font/fonts/BloxwapMono/BloxwapMono-Italic-Variable.latin.woff2',
      weight: '100 900',
      style: 'italic',
    },
  ],
  display: 'swap',
  preload: false,
  adjustFontFallback: false,
});

export { BloxwapSans, BloxwapMono };
