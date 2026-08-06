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
   * The published extension's id — an entry in the extension-port Origin
   * allow-list (`chrome-extension://<id>`).
   */
  webStoreExtensionId: "ilkfoegakbcdibloiddkcbnpgjkgjgmd",

  /**
   * The id every **unpacked** build gets, and the second default allow-list
   * entry.
   *
   * Chrome derives an unpacked extension's id from the folder path unless the
   * manifest pins a `key`, so a fresh clone used to produce an id nobody could
   * predict — and the server silently refused it. Pinning
   * {@link unpackedExtensionKey} makes that id constant, so `bun run build` +
   * "Load unpacked" works with no flags and no config.
   *
   * It is deliberately NOT the Web Store id: sharing one would stop a dev build
   * and the published extension from coexisting in the same Chrome profile.
   */
  unpackedExtensionId: "ihmmmpgoddmkefjpenoiilcfgipnmggp",

  /**
   * The `manifest.key` that produces {@link unpackedExtensionId}: base64 of a
   * DER SubjectPublicKeyInfo. **Public half only** — Chrome needs nothing else
   * to fix an unpacked id, so no private key exists in this repo to leak.
   *
   * Being public does mean another unpacked extension could copy it and claim
   * the same id, which the allow-list would then admit. That is the accepted
   * trade: it costs an attacker an extension you had to install yourself, and
   * it buys every contributor a build that just connects. The Web Store build
   * is unaffected — `key` is stripped from the store zip (see wxt.config.ts).
   */
  unpackedExtensionKey:
    "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEArd0HI6n86Yeqem5DRXaaiJbV3BEBNo0afrIU8SEQQV2NfZqQuUWGKghPolycGGsSOIc8itrPzguCfLiQEmLqrqwIWEtvV3bG0z6jPmnFrx6+tlg4YnQ8xLDcEqZCVbgI9XBpraT4sn3CeeK1N2xijYRpRzCupof9mjAnI+SV0LuVAPC/X4WMQTy/u0tbs152bjgjV2s70F/g/wipLQ36GwsIs7uC1QVzBerPDD42FXfBshqJQBdOTBDt4oD+ENFfdzBOHqRtuOrcs11Axl3nrJhppeUpLU89xEPRj/uW62WkuzTSLJe+cj1TFzVckS5xHb02PHoptPpU8613GQEViwIDAQAB",
} as const;

export type AppConfig = typeof appConfig;

/** Build a docs page URL, e.g. docsPage("/guide/sharing"). */
export function docsPage(path: string): string {
  return `${appConfig.docsUrl}${path}`;
}
