// Vajra site release values — the one place external release links, the
// version and the package name are configured. The endpoint
// src/pages/assets/site-config.js.ts serves these values as
// window.VAJRA_SITE_CONFIG, and src/scripts/site.js fills in the
// data-config / data-config-href placeholders in the pages (and hides a
// data-placeholder pill once every key it names is filled in). An empty
// value keeps the visible placeholder text already in the page.
// siteBasePath is kept for parity with the old static site's config shape;
// the Astro pages use absolute root-relative links, so no page needs it to
// resolve assets from a deep missing URL any more.
export const SITE_CONFIG = {
  siteBasePath: '',
  repositoryUrl: 'https://github.com/codekalakaars/vajra',
  changelogUrl: 'https://github.com/codekalakaars/vajra/blob/main/CHANGELOG.md',
  releaseNotesUrl: 'https://github.com/codekalakaars/vajra/releases/tag/v0.0.3',
  version: '0.0.3',
  npmPackageUrl: 'https://www.npmjs.com/package/@codekalakaars/vajra',
  npmPackage: '@codekalakaars/vajra',
  checksumsUrl: 'https://github.com/codekalakaars/vajra/releases/download/v0.0.3/SHA256SUMS',
  sbomUrl: 'https://github.com/codekalakaars/vajra/releases/download/v0.0.3/vajra-sbom.cyclonedx.json',
};
