"use strict";

const { clone } = require("./testSupport");
const { processesBody, SECONDARY_A, PRIMARY, SECONDARY_B } = require("./vitalsSupport");
const fixture = require("./fixtures/slowQueryLogs.json");
const real = require("./fixtures/slowQueryWaits.json");
const sharded = require("./fixtures/shardedSlowQueries.json");

// fixtures/slowQueryLogs.json is a sample 24 h slow query log of shopcluster (3 mongod processes, 1699 lines) with no query values.
// A row keeps the process index, log time, namespace, app name index, command name, pipeline stage names, durationMillis, docsExamined, nreturned and planSummary.
const PROCESS_IDS = [SECONDARY_A, PRIMARY, SECONDARY_B];
const AT = Date.parse("2026-11-29T07:15:00Z");

function rowOf(row) {
  return { process: row[0], t: row[1], ns: row[2], app: fixture.apps[row[3]], command: row[4], stages: row[5], ms: row[6], docs: row[7], nreturned: row[8], plan: row[9] };
}

// The Admin API returns each slow query as {line, namespace}; line is the mongod log entry as JSON text.
function lineOf(row, serial, extraCommand) {
  const collection = row.ns.slice(row.ns.indexOf(".") + 1);
  const command = { [row.command]: collection };
  if (row.stages.length > 0) command.pipeline = row.stages.map((stage) => ({ [stage]: {} }));
  Object.assign(command, extraCommand || {});
  command.$db = row.ns.slice(0, row.ns.indexOf("."));
  return {
    line: JSON.stringify({
      t: { $date: row.t },
      s: "I",
      c: "COMMAND",
      id: 51803,
      ctx: "conn" + serial,
      msg: "Slow query",
      attr: {
        type: "command",
        ns: row.ns,
        appName: row.app,
        command,
        planSummary: row.plan,
        queryShapeHash: row.queryShapeHash,
        keysExamined: 0,
        docsExamined: row.docs,
        nreturned: row.nreturned,
        opid: row.noOpid ? undefined : serial,
        durationMillis: row.ms,
      },
    }),
    namespace: row.ns,
  };
}

// count copies of one line a real 9.0.9 wrote, a second apart from 05:00 on, with the attributes a test replaces. A server repeats no operation id, so each copy has its own.
const realRows = (name, count, changes) => rowsFrom(real.lines[name], name, count, changes);

// The same for one query of a real sharded cluster, as its router, shardA or shardB logged it.
const shardedRows = (query, node, count, changes) => rowsFrom(sharded.queries[query][node], query + node, count, changes);

function rowsFrom(recorded, name, count, changes) {
  return Array.from({ length: count }, (_, i) => {
    const line = clone(recorded);
    line.t.$date = new Date(Date.parse("2026-11-29T05:00:00Z") + i * 1000).toISOString();
    Object.assign(line.attr, changes || {}, { opid: name + i });
    return { process: 1, t: line.t.$date, entry: { line: JSON.stringify(line), namespace: line.attr.ns } };
  });
}

function fixtureRows() {
  return fixture.rows.map(rowOf);
}

// A reader with listGroupProcesses and listSlowQueryLogs. env.rows is the log, env.failure(processId, callNumber) may return a failed read,
// env.pad(params) may return extra raw {line, namespace} entries for a window, env.ignoreSince makes the server answer the last `duration` whatever `since` is. A window answers the lines from since to since + duration, both ends included,
// because the documentation does not say whether the end is open; the reader must not count a boundary line twice.
function slowLogReader(env) {
  const calls = [];
  const rows = env.rows || fixtureRows();
  const lines = rows.map((row, i) => ({ process: PROCESS_IDS[row.process], at: Date.parse(row.t), entry: row.entry || lineOf(row, i + 1, row.extraCommand) }));
  return {
    calls,
    async listGroupProcesses(params) {
      calls.push(Object.assign({ operation: "listGroupProcesses" }, clone(params)));
      if (env.processesFailure) return clone(env.processesFailure);
      return { ok: true, body: env.processes || processesBody() };
    },
    async listSlowQueryLogs(params) {
      calls.push(Object.assign({ operation: "listSlowQueryLogs" }, clone(params)));
      const failed = env.failure && env.failure(params.processId, calls.filter((c) => c.operation === "listSlowQueryLogs").length);
      if (failed) return clone(failed);
      const from = env.ignoreSince ? AT - params.duration : params.since;
      const inWindow = lines.filter((l) => l.process === params.processId && l.at >= from && l.at <= from + params.duration).map((l) => l.entry);
      const padded = env.pad ? env.pad(params).concat(inWindow) : inWindow;
      return { ok: true, body: { slowQueries: padded.slice(0, params.nLogs) } };
    },
  };
}

module.exports = { AT, PROCESS_IDS, fixtureRows, lineOf, realRows, shardedRows, slowLogReader };
