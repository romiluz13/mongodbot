import { defineConfig } from "astro/config";

export default defineConfig({
  // GitHub Pages serves a project site under its repository name; anywhere else it is the root.
  base: process.env.SITE_BASE ?? "/",
  // The v7 default ("jsx") drops line breaks between inline elements; true keeps the spaces between words.
  compressHTML: true,
  devToolbar: { enabled: false },
});
