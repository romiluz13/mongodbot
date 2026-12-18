import type { Catalogue, ToolClass } from "./mcpCatalogue.mjs";

export function renderToolsSkill(catalogue: Catalogue): Record<string, string>;
export function toolsInSkill(text: string): { name: string; class: ToolClass | undefined }[];
export function compareSkillToCatalogue(
  text: string,
  catalogue: Pick<Catalogue, "tools">,
): { missing: string[]; extra: string[]; wrongClass: string[] };
