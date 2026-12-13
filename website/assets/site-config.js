/* Vajra website release values. Change them in one place for each release.
   An empty value keeps the visible PLACEHOLDER text already in the HTML.
   A pill with data-placeholder="key1,key2" is hidden automatically once every
   listed value here is filled in (see assets/site.js and README.md).
   siteBasePath is used only by 404.html: "" means relative links (the default,
   correct from file:// and from a site root); set it to the site's path within
   the host (for example "/vajra/") only if the probing in 404.html cannot find
   assets/site-config.js from a deep missing URL. */
window.VAJRA_SITE_CONFIG = {
  siteBasePath: "",
  repositoryUrl: "https://github.com/codekalakaars/vajra",
  changelogUrl: "https://github.com/codekalakaars/vajra/blob/main/CHANGELOG.md",
  releaseNotesUrl: "https://github.com/codekalakaars/vajra/releases/tag/v0.0.1",
  version: "0.0.1",
  npmPackageUrl: "https://www.npmjs.com/package/@codekalakaars/vajra",
  npmPackage: "@codekalakaars/vajra",
  checksumsUrl: "https://github.com/codekalakaars/vajra/releases/download/v0.0.1/SHA256SUMS",
  sbomUrl: "https://github.com/codekalakaars/vajra/releases/download/v0.0.1/vajra-sbom.cyclonedx.json"
};
