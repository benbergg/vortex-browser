export const codeInputConformanceCases = [
  { name: "small JSON input", source: "() => null", input: { ready: true }, timeout: 1000, accepted: true },
  { name: "source at byte limit", source: "x".repeat(65_536), input: null, timeout: 1000, accepted: true },
  { name: "source over byte limit", source: "x".repeat(65_537), input: null, timeout: 1000, accepted: false },
  { name: "UTF-8 source over byte limit", source: "界".repeat(21_846), input: null, timeout: 1000, accepted: false },
  { name: "oversized JSON input", source: "() => null", input: "x".repeat(262_143), timeout: 1000, accepted: false },
  { name: "timeout over limit", source: "() => null", input: null, timeout: 60_001, accepted: false },
];
