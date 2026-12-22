// Apart from factSheet.ts, which imports modules that need these names while they load.

export const DEPLOYMENT_FACTS_TOOL = "deployment_facts";
export const WHAT_CHANGED_TOOL = "what_changed";
/** Read from MongoDBot's own record: citable for what the record says, never for the deployment now. */
export const FACT_TOOLS: readonly string[] = [DEPLOYMENT_FACTS_TOOL, WHAT_CHANGED_TOOL];
