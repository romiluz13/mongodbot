/**
 * Which of MongoDB's official skills, and which question to its knowledge base,
 * a run opens with. Code picks them, so that using them does not depend on the
 * model thinking of it. Every question is fixed text: nothing of the deployment
 * can enter one.
 */

import { AIMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { SEARCH_KNOWLEDGE_TOOL_NAME } from "@mongodb-js/atlas-agents-core";

import { callerPayload } from "./chatRun.js";
import { afterLastHumanMessage } from "./evidenceLedger.js";

const QUERY = "mongodb-query-optimizer";
const SCHEMA = "mongodb-schema-design";
const SEARCH = "mongodb-search-and-ai";
const CONNECTION = "mongodb-connection";

export interface ExpertOpening {
  /** Absent when no official skill covers the subject. */
  readonly skill?: string;
  readonly question?: string;
}

const SLOW: ExpertOpening = { skill: QUERY, question: "How do I find the cause of slow queries and choose an index that supports them?" };
const CONNECTIONS: ExpertOpening = { skill: CONNECTION, question: "How do I find the cause of a high number of connections and size the connection pool?" };
const DISK: ExpertOpening = { question: "How do I fix high disk space use on an Atlas cluster and prevent blocked writes?" };
const LOAD: ExpertOpening = { skill: QUERY, question: "How do I find the cause of high CPU or memory use on an Atlas cluster?" };
const REPLICATION: ExpertOpening = { question: "How do I find the cause of replication lag or a short oplog window in Atlas?" };
const HOSTS: ExpertOpening = { question: "What makes an Atlas cluster node unavailable or start an election, and what should I check?" };
const ANY_ALERT: ExpertOpening = { question: "How do I investigate and resolve an Atlas alert?" };
const ANY_FINDING: ExpertOpening = { question: "What are the recommended practices for operating a MongoDB Atlas cluster?" };

const BY_DETECTOR: Readonly<Record<string, ExpertOpening>> = {
  slow_query: SLOW,
  query_shapes: SLOW,
  namespace_latency: SLOW,
  suggested_index: { skill: QUERY, question: "How do I order the fields of a compound index, and what does an extra index cost on writes?" },
  drop_index: { skill: QUERY, question: "How do I remove unused or redundant indexes safely, and how do hidden indexes help?" },
  data_size: { skill: SCHEMA, question: "How do I keep collections, documents and indexes from growing without bound?" },
  disk_forecast: DISK,
  access_list: { question: "What are the security recommendations for the Atlas IP access list?" },
  db_users: { question: "How do I give MongoDB database users the least privilege they need?" },
  auditing: { question: "How do I set up database auditing in Atlas?" },
  failed_logins: { question: "How do I investigate failed authentication attempts on an Atlas cluster?" },
  alert_configs: { question: "Which Atlas alerts are recommended for a production cluster?" },
  backups: { question: "How do I check and fix Atlas cloud backups, and what backup policy is recommended?" },
  hosts: HOSTS,
  events: HOSTS,
};

const BY_CHECKUP: Readonly<Record<string, ExpertOpening>> = {
  schema: { skill: SCHEMA, question: "Which schema design anti-patterns should I look for, and how do I fix them?" },
  queries: { skill: QUERY, question: "What are the best practices for indexes and query performance?" },
  search: { skill: SEARCH, question: "What are the best practices for MongoDB Search and Vector Search indexes?" },
  connections: { skill: CONNECTION, question: "What are the best practices for connection pools and the resilience of an Atlas cluster?" },
};

/** By a word of the metric or event an alert or a vitals finding names; the first that matches. */
const BY_METRIC: readonly (readonly [RegExp, ExpertOpening])[] = [
  [/connections?/i, CONNECTIONS],
  [/disk|storage|writes_blocked/i, DISK],
  [/query_targeting|scanned|scan_ratio/i, SLOW],
  [/oplog|replication/i, REPLICATION],
  [/cpu|memory|cache|tickets/i, LOAD],
  [/host|primary|election|cluster_mongos/i, HOSTS],
];

const byMetric = (words: string): ExpertOpening | undefined => BY_METRIC.find(([pattern]) => pattern.test(words))?.[1];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const firstOf = (value: unknown): Record<string, unknown> | undefined => (Array.isArray(value) ? value.find(isRecord) : undefined);
const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

/** The opening of a scheduled run, from the subject its payload puts first; undefined when the payload names none. */
export function scheduledOpening(payload: unknown): ExpertOpening | undefined {
  const caller = callerPayload(payload);
  const alert = firstOf(caller?.["alerts"]);
  if (alert !== undefined) return byMetric(`${textOf(alert["metricName"])} ${textOf(alert["eventTypeName"])}`) ?? ANY_ALERT;
  const topic = textOf(caller?.["topic"]);
  if (Object.hasOwn(BY_CHECKUP, topic)) return BY_CHECKUP[topic];
  const finding = firstOf(caller?.["findings"]);
  if (finding === undefined) return undefined;
  const detector = textOf(finding["detector"]);
  if (Object.hasOwn(BY_DETECTOR, detector)) return BY_DETECTOR[detector];
  // A vitals finding is named vitals:<cluster>:<metric>; the cluster's name says nothing about the subject.
  return byMetric(textOf(finding["id"]).split(":").at(-1) ?? "") ?? ANY_FINDING;
}

/** The skill the owner's words clearly ask for, in English or Hebrew; the first that matches. */
const BY_TOPIC: readonly (readonly [RegExp, string])[] = [
  [/\b(?:atlas search|vector search|full[- ]text|autocomplete|semantic search|hybrid search|search index(?:es)?|embeddings?)\b|\$(?:vector)?search\b|\u05d7\u05d9\u05e4\u05d5\u05e9 (?:\u05d5\u05e7\u05d8\u05d5\u05e8\u05d9|\u05e1\u05de\u05e0\u05d8\u05d9)/iu, SEARCH],
  [/\b(?:schemas?|data model(?:l?ing)?|unbounded arrays?|anti-?patterns?|embed(?:ding)? (?:or|vs\.?|versus) referenc\w*)\b|\u05e1\u05db\u05de\u05d4|\u05e1\u05db\u05d9\u05de\u05d4|\u05de\u05d5\u05d3\u05dc \u05d4?\u05e0\u05ea\u05d5\u05e0\u05d9\u05dd/iu, SCHEMA],
  [/\b(?:connection pool\w*|maxPoolSize|ECONNREFUSED|too many connections|MongoClient)\b|\u05d7\u05d9\u05d1\u05d5\u05e8\u05d9\u05dd/iu, CONNECTION],
  [/\b(?:slow(?:er|est)?|index(?:es|ing)?|performance|optimi[sz]\w*|COLLSCAN|explain plan)\b|\u05d0\u05d9\u05d8\u05d9|\u05d0\u05d9\u05e0\u05d3\u05e7\u05e1|\u05d1\u05d9\u05e6\u05d5\u05e2\u05d9\u05dd/iu, QUERY],
];

// mongodb-mcp-tools is this project's own list of tools, not a skill of MongoDB's.
const SKILL_FILE = /(?:^|\/)skills\/(mongodb(?!-mcp-tools\/)(?:-[a-z]+)*)\/SKILL\.md$/;

/** The official skill this path is the SKILL.md of. */
export const skillAt = (filePath: unknown): string | undefined => SKILL_FILE.exec(textOf(filePath))?.[1];

/** The official skills whose SKILL.md came back in these messages, in the order they were read. */
export function skillsRead(messages: readonly BaseMessage[]): string[] {
  const asked = new Map<string, string>();
  const read = new Set<string>();
  for (const message of messages) {
    if (AIMessage.isInstance(message)) {
      for (const call of message.tool_calls ?? []) {
        const skill = call.name === "read_file" ? skillAt(call.args?.["file_path"]) : undefined;
        if (skill !== undefined && call.id !== undefined) asked.set(call.id, skill);
      }
    } else if (ToolMessage.isInstance(message) && message.status !== "error") {
      const skill = asked.get(message.tool_call_id);
      // A read that found no file answers with words of its own, not with the skill's.
      if (skill !== undefined && new RegExp(`\\bname: ${skill}\\b`).test(message.text)) read.add(skill);
    }
  }
  return [...read];
}

/** The same, for the run that starts at the latest human message. */
export function skillsReadInRun(messages: readonly BaseMessage[]): string[] {
  return skillsRead(afterLastHumanMessage(messages));
}

/** The opening of the owner's own chat message: the skill its words ask for, unless this conversation holds it already. */
export function chatOpening(words: string, earlier: readonly BaseMessage[]): ExpertOpening | undefined {
  const skill = BY_TOPIC.find(([pattern]) => pattern.test(words))?.[1];
  return skill === undefined || skillsRead(earlier).includes(skill) ? undefined : { skill };
}

// More lines than any SKILL.md has: read_file returns 100 lines when no limit is given.
const WHOLE_FILE = 2_000;
const PAGES = 2;

/** The calls that make an opening: one skill file, whole, and one bounded knowledge search. */
export function expertCalls({ skill, question }: ExpertOpening, skillFolder: string, searchOffered: boolean): { prefix: string; name: string; args: Record<string, unknown> }[] {
  return [
    ...(skill === undefined ? [] : [{ prefix: "skill", name: "read_file", args: { file_path: `${skillFolder.replace(/\/+$/, "")}/${skill}/SKILL.md`, offset: 0, limit: WHOLE_FILE } }]),
    ...(question === undefined || !searchOffered ? [] : [{ prefix: "knowledge", name: SEARCH_KNOWLEDGE_TOOL_NAME, args: { query: question, limit: PAGES } }]),
  ];
}
