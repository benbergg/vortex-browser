export const timeoutConformanceCases = [
  { action: "dom.click", params: {}, hubMs: 40_000, cliTransportMs: 50_000 },
  { action: "page.navigate", params: {}, hubMs: 65_000, cliTransportMs: 75_000 },
  { action: "dom.click", params: { timeout: 45_000 }, hubMs: 55_000, cliTransportMs: 65_000 },
];
