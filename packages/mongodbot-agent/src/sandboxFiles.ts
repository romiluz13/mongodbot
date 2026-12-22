// The file operations of the deep agent over the platform's sandbox, where deepagents 1.17.3 and the Tool Pod
// (agent-engine-runner-shared and agent-engine-sdk-langgraph 0.11.18) would otherwise mislead the model or lose
// history. What a search or a read reports as absent, the owner is told is absent.
import path from "node:path";

import { ToolMessage } from "@langchain/core/messages";
import { createFilesystemMiddleware, type BackendProtocolV2, type FilesystemMiddlewareOptions, type GrepMatch, type GrepResult, type ReadResult } from "deepagents";

import { openingTurns } from "./openingTurns.js";

const SAVED_RESULTS = "/large_tool_results/";
const HISTORY = "conversation_history";
const IN_SAVED_RESULTS = /(^|\/)large_tool_results\//;
const IN_HISTORY = /(^|\/)conversation_history\//;
const FOLD_CHARS = 2_000;

// read_file pages by line and gives no offset into a line longer than one page, and a tool result is often a single line
// of JSON: without folding, everything past the first page of a saved result could not be read. Every part of a folded
// line but the last holds at least FOLD_CHARS and the last holds fewer, so a search can put the line together again.
function folded(line: string): string[] {
  const parts: string[] = [];
  let start = 0;
  while (line.length - start >= FOLD_CHARS) {
    let end = start + FOLD_CHARS;
    // Not between the halves of a surrogate pair: each half alone is written to disk as U+FFFD.
    if ((line.codePointAt(end - 1) ?? 0) > 0xffff) end += 1;
    parts.push(line.slice(start, end));
    start = end;
  }
  parts.push(line.slice(start));
  return parts;
}

const foldedLines = (text: string): string => text.split("\n").flatMap(folded).join("\n");

/** The lines of a file that hold `pattern`, numbered as read_file numbers them; a pattern a fold cut is on the line it starts. */
function matchesIn(filePath: string, content: Uint8Array, pattern: string): GrepMatch[] {
  const lines = new TextDecoder().decode(content).split("\n");
  if (lines.at(-1) === "") lines.pop();
  const saved = IN_SAVED_RESULTS.test(filePath);
  const matches: GrepMatch[] = [];
  for (let first = 0, next = 0; first < lines.length; first = next) {
    next = first + 1;
    while (saved && next < lines.length && lines[next - 1]!.length >= FOLD_CHARS) next += 1;
    const parts = lines.slice(first, next);
    const whole = parts.join("");
    let at = whole.indexOf(pattern);
    let start = 0;
    for (let index = 0; index < parts.length && at !== -1; index += 1) {
      const end = start + parts[index]!.length;
      if (at < end) {
        matches.push({ path: filePath, line: first + index + 1, text: whole.slice(start, Math.max(end, at + pattern.length)) });
        at = whole.indexOf(pattern, end);
      }
      start = end;
    }
  }
  return matches;
}

function capped(matches: GrepMatch[], maxCount: number | null | undefined): GrepResult {
  const truncated = maxCount != null && matches.length > maxCount;
  return { matches: truncated ? matches.slice(0, maxCount) : matches, truncated };
}

const unsearched = (searched: string, why: string | undefined): GrepResult => ({
  error: `${searched} could not be searched, so nothing is known about what it holds: ${why ?? "no reason given"}`,
});

interface SavedSearch {
  readonly matches: GrepMatch[];
  /** The files read whole: their matches replace the backend's, which miss what a fold cut. */
  readonly files: ReadonlySet<string>;
  /** Why some saved result under the search was not read. */
  readonly failure?: string;
}

/** The saved results a search of the directory `searched` covers, searched across their folds. */
async function searchSavedResults(target: BackendProtocolV2, pattern: string, searched: string | undefined, glob: string | null | undefined): Promise<SavedSearch> {
  const base = !searched || searched === "." ? "" : searched.replace(/\/$/, "");
  const directory = IN_SAVED_RESULTS.test(`${base}/`) ? `${base}/` : `${base}${SAVED_RESULTS}`;
  const matches: GrepMatch[] = [];
  const files = new Set<string>();
  const listed = await target.ls(directory);
  // The directory is not there until a result has been saved.
  if (listed.error !== undefined) return { matches, files, ...(listed.error.includes("ENOENT") ? {} : { failure: `${directory}: ${listed.error}` }) };
  let failure: string | undefined;
  for (const entry of listed.files ?? []) {
    if (entry.is_dir || (glob != null && !path.matchesGlob(path.basename(entry.path), glob))) continue;
    const [file] = await target.downloadFiles!([entry.path]);
    if (!file?.content) {
      failure = `${entry.path}: ${file?.error ?? "no content"}`;
      continue;
    }
    files.add(entry.path);
    matches.push(...matchesIn(entry.path, file.content, pattern));
  }
  return { matches, files, ...(failure === undefined ? {} : { failure }) };
}

async function search(target: BackendProtocolV2, pattern: string, searched?: string, glob?: string | null, maxCount?: number): Promise<GrepResult> {
  const found = (await target.grep(pattern, searched, glob, maxCount)) as GrepResult;
  if (found.error !== undefined) return found;
  const matched = found.matches ?? [];
  // A backend that matched the named file itself has searched it.
  if (matched.length > 0 && matched.every((match) => match.path === searched)) return found;
  // The Tool Pod's grep walks its path as a directory, so a search of one file finds nothing whatever the file holds
  // (agent-engine-runner-shared 0.11.18 filesystemGrep).
  if (matched.length === 0 && searched !== undefined && !searched.endsWith("/") && searched !== ".") {
    const [file] = await target.downloadFiles!([searched]);
    if (file?.content) return capped(matchesIn(searched, file.content, pattern), maxCount);
    const listed = await target.ls(searched);
    if (listed.error !== undefined) return unsearched(searched, file?.error ?? listed.error);
  }
  const saved = await searchSavedResults(target, pattern, searched, glob);
  const matches = [...matched.filter((match) => !saved.files.has(match.path)), ...saved.matches];
  if (matches.length === 0) {
    if (saved.failure !== undefined) return unsearched(searched ?? "/", saved.failure);
    return found.truncated ? unsearched(searched ?? "/", "the search stopped early, at its time limit, before finding anything") : found;
  }
  const result = capped(matches, maxCount);
  return { ...result, truncated: result.truncated === true || found.truncated === true || saved.failure !== undefined };
}

// The Tool Pod answers with the real path inside its session folder, which read_file does not accept.
function byFolderName(result: GrepResult): GrepResult {
  const matches = result.matches?.map((match) => {
    const at = Math.max(...[SAVED_RESULTS, `/${HISTORY}/`].map((folder) => match.path.lastIndexOf(folder)));
    return at > 0 ? { ...match, path: match.path.slice(at) } : match;
  });
  return matches === undefined ? result : { ...result, matches };
}

// Every allowed folder, searched in turn, for a grep that names no path or the root.
async function searchFolders(target: BackendProtocolV2, pattern: string, folders: readonly string[], glob?: string | null, maxCount?: number): Promise<GrepResult> {
  const matches: GrepMatch[] = [];
  const failures: string[] = [];
  let truncated = false;
  for (const folder of folders) {
    const found = await search(target, pattern, `${folder}/`, glob, maxCount);
    if (found.error !== undefined) {
      // A folder is not there until something was saved in it.
      if (!found.error.includes("ENOENT")) failures.push(found.error);
      continue;
    }
    matches.push(...(found.matches ?? []));
    truncated ||= found.truncated === true;
  }
  if (matches.length === 0 && failures.length > 0) return { error: failures[0]! };
  const result = capped(matches, maxCount);
  return { ...result, truncated: result.truncated === true || truncated || failures.length > 0 };
}

// The Tool Pod returns a page of lines and nothing about it, so read_file gave no next offset and a page cut at its line
// limit looked like the end of the file. One line more than asked for tells which it is.
async function readPage(target: BackendProtocolV2, filePath: string, offset = 0, limit?: number): Promise<ReadResult> {
  if (limit === undefined || limit === 0) return target.read(filePath, offset, limit);
  const result = (await target.read(filePath, offset, limit + 1)) as ReadResult;
  if (result.error !== undefined || result.startLine !== undefined || typeof result.content !== "string") return result;
  if (result.content === "") {
    // The Tool Pod answers an offset past the end with empty content, which read_file shows as a blank page.
    return offset > 0 ? { error: `offset ${offset} is past the end of ${filePath}: the file has no line there or after it` } : result;
  }
  const lines = result.content.split(/(?<=\n)/);
  const page = lines.slice(0, limit);
  const end = offset + page.length;
  return { ...result, content: page.join(""), startLine: offset + 1, endLine: end, ...(lines.length > limit ? { nextOffset: end } : { totalLines: end }) };
}

/**
 * The backend the deep agent is built on: saved results are folded and still searched whole, a search of one file reads
 * it, a page of a file says where to read on or where the file ends, and the conversation history can be appended to.
 *
 * `readable` names the folders the model may read besides the saved results and the history. Nothing else is read or
 * searched for it: the Tool Pod's own environment holds the model key and the MCP secret (agents/mongodbot/agent.yaml).
 */
export function sandboxFiles<Backend extends object>(backend: Backend, readable: readonly string[]): Backend {
  const folders = [...readable, SAVED_RESULTS, `/${HISTORY}`].map((folder) => folder.replace(/\/+$/, ""));
  const allows = (filePath: string): boolean => !filePath.includes("..") && [...folders, HISTORY].some((folder) => filePath === folder || filePath.startsWith(`${folder}/`));
  const outside = (filePath: string): { error: string } => ({ error: `${filePath} may not be read: the file tools reach only ${folders.join(", ")}, by a path with no ".."` });
  return new Proxy(backend, {
    get(target, property) {
      // The Tool Pod has no upload handler, so every history offload after a conversation's first failed. Without
      // uploadFiles deepagents appends through edit.
      if (property === "uploadFiles") return undefined;
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      const files = target as unknown as BackendProtocolV2;
      if (property === "write") return (filePath: string, content: string) => files.write(filePath, IN_SAVED_RESULTS.test(filePath) ? foldedLines(content) : content);
      if (property === "grep") {
        return async (pattern: string, searched?: string, glob?: string | null, maxCount?: number) => {
          if (glob?.includes("..")) return outside(glob);
          if (!searched || searched === "." || searched === "/") return byFolderName(await searchFolders(files, pattern, folders, glob, maxCount));
          return allows(searched) ? byFolderName(await search(files, pattern, searched, glob, maxCount)) : outside(searched);
        };
      }
      if (property === "read") return async (filePath: string, offset?: number, limit?: number) => (allows(filePath) ? readPage(files, filePath, offset, limit) : outside(filePath));
      // The Tool Pod's edit expands `$` patterns in the new text unless it replaces every occurrence; the old text of an
      // append is the whole file, which occurs once.
      if (property === "edit") {
        return (filePath: string, oldString: string, newString: string, replaceAll?: boolean) =>
          files.edit(filePath, oldString, newString, IN_HISTORY.test(filePath) ? true : replaceAll);
      }
      return value.bind(target);
    },
  });
}

// deepagents 1.17.3 READ_FILE_TRUNCATION_MSG tells the model to run `execute`, which this agent does not have.
const SHELL_ADVICE = /\[Output was truncated due to size limits\.[\s\S]*?split long lines\.\]/;
const READ_ON = "[Output was truncated due to size limits. Read on from the next offset in the header below, if it gives one, or search the file with grep.]";
// deepagents 1.17.3 GREP_TRUNCATION_NOTE names the match cap as the only reason a search is incomplete.
const MATCH_CAP_NOTE = /Note: the search stopped early because it hit the maximum match count\.[\s\S]*?to see the rest\./;
const INCOMPLETE_NOTE = "Note: the matches above are valid but may be incomplete: the search stopped at its match or time limit, or a saved result could not be read. Narrow the pattern or the path to see the rest.";

// Only the notices above the status header: what follows is the file's own text.
function withoutShellAdvice(text: string): string {
  const header = text.indexOf("\n@@ ");
  return header === -1 ? text : text.slice(0, header).replace(SHELL_ADVICE, READ_ON) + text.slice(header);
}

// Only the last occurrence, which is the note deepagents appended: an earlier one is a matched line.
function withTrueReason(text: string): string {
  const note = text.lastIndexOf("Note: the search stopped early");
  return note === -1 ? text : text.slice(0, note) + text.slice(note).replace(MATCH_CAP_NOTE, INCOMPLETE_NOTE);
}

const REWORDINGS: Record<string, (text: string) => string> = { read_file: withoutShellAdvice, grep: withTrueReason };

function reworded(message: ToolMessage, reword: (text: string) => string): ToolMessage {
  const content =
    typeof message.content === "string"
      ? reword(message.content)
      : message.content.map((block) => (block.type === "text" && typeof block.text === "string" ? { ...block, text: reword(block.text) } : block));
  const { id, name, tool_call_id, status, artifact, metadata, additional_kwargs, response_metadata } = message;
  return new ToolMessage({ content, id, name, tool_call_id, status, artifact, metadata, additional_kwargs, response_metadata });
}

type WrapToolCall = (request: { toolCall: { id?: string; name: string } }, handler: unknown) => Promise<unknown>;

/** deepagents' FilesystemMiddleware, under its own name, with notices that fit this agent: no tool it lacks, no wrong reason. */
export function sandboxFilesystemMiddleware(options: FilesystemMiddlewareOptions) {
  const inner = createFilesystemMiddleware(options);
  const wrapToolCall = inner.wrapToolCall as WrapToolCall | undefined;
  if (typeof wrapToolCall !== "function") return inner;
  // Here, because this is the outermost of the tool wrappers and moves a long result to a file itself.
  const inTurn = openingTurns();
  return {
    ...inner,
    async wrapToolCall(...[request, handler]: Parameters<WrapToolCall>) {
      const result = await inTurn(request.toolCall.id, () => wrapToolCall.call(inner, request, handler));
      const reword = REWORDINGS[request.toolCall.name];
      return reword !== undefined && ToolMessage.isInstance(result) ? reworded(result, reword) : result;
    },
  } as unknown as typeof inner;
}
