import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { explainPlaywrightResults } from "@agentpath/core/explain";
import type { PlaywrightExplanation } from "@agentpath/core/explain";
import { formatExplanations, wordedForTests } from "./explain.js";

/** Options from the reporter's entry in playwright.config, such as `['agentpath/playwright-reporter', { outputFile: 'explain.json' }]`. */
export type ReporterOptions = {
  /** Where to write the explanations as JSON. Default: agentpath-explain.json in the first project's output directory. */
  outputFile?: string;
};

type Config = { projects: { outputDir: string }[] };

/**
 * A Playwright reporter that runs `agentpath explain` on the run's own output when it ends, so each failed test's
 * finding (whether the recorded page points to the test or the site) appears in the run's output with no
 * separate command and no change to any test. It reads only the files Playwright wrote, as `explain` does: it
 * acts on no page, applies no suggestion and changes no verdict. Names in its output are untrusted page text.
 */
export default class AgentPathReporter {
  readonly #options: ReporterOptions;
  #directories: string[] = [];

  constructor(options: ReporterOptions = {}) {
    this.#options = options;
  }

  /** Output goes to stdout only at the end; Playwright keeps its own default terminal reporter. */
  printsToStdio(): boolean {
    return false;
  }

  onBegin(config: Config): void {
    this.#directories = [...new Set(config.projects.map((project) => project.outputDir))];
  }

  async onEnd(): Promise<void> {
    const results: PlaywrightExplanation[] = [];
    for (const directory of this.#directories) {
      try {
        results.push(...await explainPlaywrightResults(directory));
      } catch {
        // A project that wrote no output (nothing ran, or nothing failed) has no directory to read.
      }
    }
    if (!results.length) return;
    console.log(["", `AgentPath: ${results.length} failed test${results.length === 1 ? "" : "s"} explained from this run's output. Nothing was changed or applied.`, "",
      ...formatExplanations(results)].join("\n"));
    const file = this.#options.outputFile ?? (this.#directories[0] ? join(this.#directories[0], "agentpath-explain.json") : undefined);
    if (!file) return;
    try {
      await writeFile(file, `${JSON.stringify({ untrusted: "page-provided text", results: wordedForTests(results) }, null, 2)}\n`);
      console.log(`Explanations as JSON: ${file}`);
    } catch {
      console.log("AgentPath could not write the explanations file; the text above is complete.");
    }
  }
}
