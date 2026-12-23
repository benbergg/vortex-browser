/**
 * CLI commands for session-scoped domain policy configuration.
 */
import type { Command } from "commander";
import { sendRequest } from "../client.js";
import { printResponse, exitWithError } from "../output.js";
import { getGlobalOpts } from "./helpers.js";

function parseDomainList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return value.split(",").map((item) => item.trim());
}

async function sendPolicy(
  cmd: Command,
  action: string,
  params: Record<string, unknown>,
): Promise<void> {
  const { port, session, tab, pretty, quiet } = getGlobalOpts(cmd);
  try {
    const resp = await sendRequest(action, params, { port, session, tabId: tab });
    printResponse(resp, { pretty, quiet });
  } catch (err: any) {
    exitWithError(err.message);
  }
}

export function registerPolicyCommand(program: Command): void {
  const policy = program.command("policy").description("Session domain policy (default: off)");

  policy
    .command("get")
    .description("Show this session's active domain policy")
    .action(async (_opts: unknown, cmd: Command) => {
      await sendPolicy(cmd, "domainPolicy.get", {});
    });

  policy
    .command("clear")
    .description("Clear this session's domain policy (explicit null)")
    .action(async (_opts: unknown, cmd: Command) => {
      await sendPolicy(cmd, "domainPolicy.set", { policy: null });
    });

  policy
    .command("set")
    .description("Set allowed/blocked hostnames for this session")
    .option("--allowed <domains>", "comma-separated allowed hostnames (leading *. wildcard supported)")
    .option("--blocked <domains>", "comma-separated blocked hostnames (leading *. wildcard supported)")
    .action(async (opts: { allowed?: string; blocked?: string }, cmd: Command) => {
      if (opts.allowed === undefined && opts.blocked === undefined) {
        exitWithError("policy set requires --allowed or --blocked (use policy clear to clear)");
        return;
      }
      const input: Record<string, unknown> = {};
      const allowed = parseDomainList(opts.allowed);
      const blocked = parseDomainList(opts.blocked);
      if (allowed !== undefined) input.allowedDomains = allowed;
      if (blocked !== undefined) input.blockedDomains = blocked;
      await sendPolicy(cmd, "domainPolicy.set", { policy: input });
    });
}
