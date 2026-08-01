export const appConfig = {
  /** Server name advertised over MCP. */
  name: "monkbrowse",
  /** Public docs site (GitHub Pages project URL). One place to swap a domain. */
  docsUrl: "https://monkfromearth.github.io/monkbrowse",
  /** Source repo. */
  repoUrl: "https://github.com/monkfromearth/monkbrowse",
  /** Chrome Web Store listing. */
  webStoreUrl:
    "https://chromewebstore.google.com/detail/monkbrowse/ilkfoegakbcdibloiddkcbnpgjkgjgmd",
  /**
   * The published extension's id — the default entry in the extension-port
   * Origin allow-list (`chrome-extension://<id>`). Unpacked/dev builds have
   * path-derived ids; allow those with `--allow-extension`.
   */
  webStoreExtensionId: "ilkfoegakbcdibloiddkcbnpgjkgjgmd",
} as const;

export type AppConfig = typeof appConfig;

/** Build a docs page URL, e.g. docsPage("/guide/sharing"). */
export function docsPage(path: string): string {
  return `${appConfig.docsUrl}${path}`;
}
