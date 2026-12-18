import { defineConfig } from "astro/config";

export default defineConfig({
  // The v7 default ("jsx") drops line breaks between inline elements; true keeps the spaces between words.
  compressHTML: true,
  devToolbar: { enabled: false },
});
