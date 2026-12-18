export const CHANGE_NOTICE: string;
export const ADAPTATIONS: Readonly<Record<string, readonly { upstream: string; ours: string }[]>>;
export const CATALOGUE_ADAPTATIONS: Readonly<Record<string, readonly { upstream: string; ours: string }[]>>;
export function adaptSkillText(file: string, text: string): string;
export function restoreSkillText(file: string, text: string): string;
export function pendingAdaptations(skillsDir: string): { file: string; target: string; adapted: string }[];
export function applyAdaptations(skillsDir: string): string[];
