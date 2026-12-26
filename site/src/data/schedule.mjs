// The one statement of the schedule on this site. test/schedule.test.mjs holds it to the triggers, the Functions,
// the runner and the README.
export const triggers = {
  advisor: "*/15 * * * *",
  brief: "*/15 * * * *",
  deadman: "0 * * * *",
  gate: "*/5 * * * *",
  reconcile: "* * * * *",
  sweep: "2,32 * * * *",
  telegramPoll: "* * * * *",
};

export const schedule = {
  alertEveryMinutes: 5,
  sweepMinutes: [2, 32],
  advisorAt: "06:45",
  briefAt: "07:00",
  quiet: { start: "22:00", end: "07:00" },
};

export const rows = [
  { id: "alerts", when: "every 5 minutes", what: "open Atlas alerts" },
  { id: "sweep", when: "at minutes 2 and 32", what: "Atlas events, cluster vitals, backups, node checks, bursts of failed logins, Atlas secrets about to expire" },
  { id: "advisor", when: "06:45 in your zone", what: "suggested and unused indexes, slow queries, query shapes and which are new or much heavier, a disk on course to reach 90% within 30 days, alert settings, IP access list, database users, database sizes" },
  { id: "brief", when: "07:00 in your zone", what: "a morning brief that opens with the one thing to do first, when there is one, and includes the Atlas alerts still open and what it could not read and why" },
  { id: "followup", when: "a day after you approve an index", what: "whether the index's main query does less work per run, told in the next morning brief" },
  { id: "checkup", when: "06:45, Sunday to Wednesday, if you turn it on", what: "an expert checkup of one subject: schema, queries, search or connections" },
  { id: "deadman", when: "hourly", what: "a message if the 5-minute check has stopped while the runner is still running" },
  { id: "chat", when: "every minute", what: "your chat messages" },
];
