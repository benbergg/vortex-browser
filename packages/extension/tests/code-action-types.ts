import type { ActionRouter } from "../src/lib/router.js";

declare const router: ActionRouter;
const handler = async () => null;
router.register("code.start", handler);
router.registerAll({ "code.next": handler });
// @ts-expect-error An undeclared action must first be added to the shared action/policy contract.
router.register("unclassified.action", handler);
// @ts-expect-error Bulk registration must not bypass the same contract.
router.registerAll({ "unclassified.action": handler });
