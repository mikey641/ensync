import { defineConfig } from 'vite'

// Relative asset URLs keep the built PWA mounted under any HTTPS path.
// The public site serves it at https://ensync.vercel.app/mobile/.
export default defineConfig({
  base: './',
  // The shared message parser lives outside mobile/. A standalone mobile
  // install must resolve its dependencies from this app's node_modules.
  resolve: { dedupe: ['mdast-util-from-markdown', 'mdast-util-directive', 'micromark-extension-directive'] },
})
