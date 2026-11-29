import { buildLaunch, resolveDshCommand } from "../dsh.mjs";
import { runCommand } from "../process.mjs";
import { DEFAULT_SDK_PROFILE } from "./client.mjs";

const VALID_ACTIONS = new Set(["list", "add", "remove"]);

export function manageDshPlugins(options = {}) {
  const action = String(options.action || "").trim().toLowerCase();
  if (!VALID_ACTIONS.has(action)) {
    throw new Error(`Unsupported plugin action "${action}". Expected list, add, or remove.`);
  }
  const env = options.env ?? process.env;
  const profile = options.profile || DEFAULT_SDK_PROFILE;
  const pkg = typeof options.pkg === "string" ? options.pkg.trim() : "";

  if ((action === "add" || action === "remove") && !pkg) {
    throw new Error(`Plugin action "${action}" requires a package name.`);
  }

  const args = ["plugin", "--profile", profile, action];
  if (pkg) {
    args.push(pkg);
  }

  const command = resolveDshCommand(env);
  const launch = buildLaunch(command, args, process.platform);
  const result = runCommand(launch.command, launch.args, {
    cwd: options.cwd || process.cwd(),
    env,
    shell: launch.shell
  });

  const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n");
  const ok = !result.error && result.status === 0;
  return {
    ok,
    action,
    output: result.error ? result.error.message : output,
    exitCode: result.error ? 1 : result.status
  };
}
