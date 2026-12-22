import { defineConfig } from "astro/config";

export default defineConfig({
  // A shared link needs whole addresses; the Pages workflow passes the one it deploys to.
  site: process.env.SITE_ORIGIN ?? "http://localhost:4321",
  // GitHub Pages serves a project site under its repository name; anywhere else it is the root.
  base: process.env.SITE_BASE ?? "/",
  // The v7 default ("jsx") drops line breaks between inline elements; true keeps the spaces between words.
  compressHTML: true,
  devToolbar: { enabled: false },
});
