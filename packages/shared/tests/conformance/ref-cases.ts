export const refConformanceSnapshot = {
  snapshotId: "snap_conformance",
  version: 2,
  url: "https://example.test/",
  title: "Conformance",
  elements: [
    { index: 12, ref: "@e12", frameId: 0, role: "button", name: "Save" },
    { index: 3, ref: "@f1e3", frameId: 1, role: "button", name: "Next" },
  ],
};

export const refConformanceCases = [
  { ref: "@e12", expected: { index: 12, snapshotId: "snap_conformance" } },
  { ref: "@f1e3", expected: { index: 3, frameId: 1, snapshotId: "snap_conformance" } },
];
