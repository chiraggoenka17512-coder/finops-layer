import { parseCliAndEnv, printUsage } from "./lib/config.mjs";
import { TestRunner } from "./lib/runner.mjs";
import { registerTier1Tests } from "./tests/tier1_features.mjs";
import { registerTier2Tests } from "./tests/tier2_edges.mjs";
import { registerTier3Tests } from "./tests/tier3_pairwise.mjs";
import { registerTier4Tests } from "./tests/tier4_workflows.mjs";

async function main() {
  let config;
  try {
    config = parseCliAndEnv(process.argv.slice(2), process.env);
  } catch (err) {
    console.error(`[ERROR] ${err.message}`);
    console.error("Run with --help for usage.");
    process.exit(2);
  }

  if (config.help) {
    printUsage();
    process.exit(0);
  }

  const runner = new TestRunner();
  registerTier1Tests(runner);
  registerTier2Tests(runner);
  registerTier3Tests(runner);
  registerTier4Tests(runner);

  const exitCode = config.validate
    ? await runner.runOfflineValidation(config)
    : await runner.runLive(config);

  process.exit(exitCode);
}

main().catch((err) => {
  console.error("[FATAL]", err);
  process.exit(1);
});
