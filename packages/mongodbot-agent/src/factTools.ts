// Apart from factSheet.ts, which imports modules that need these names while they load.

export const DEPLOYMENT_FACTS_TOOL = "deployment_facts";
export const WHAT_CHANGED_TOOL = "what_changed";
export const INCIDENT_FILE_TOOL = "incident_file";
/** Opens the last part of the incident file. All text from here on was written by a model in an earlier run, so it supports nothing. */
export const EARLIER_RUNS_HEADING = "## What earlier runs wrote (a guess to test, not a reading)";
/** Read from MongoDBot's own record: citable for what the record says, never for the deployment now. */
export const FACT_TOOLS: readonly string[] = [DEPLOYMENT_FACTS_TOOL, WHAT_CHANGED_TOOL, INCIDENT_FILE_TOOL];
