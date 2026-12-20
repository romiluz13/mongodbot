// All words on the site. A `claim` is a statement about the product; `from` holds the README text it rests on,
// and test/page.test.mjs fails when that text is no longer there.
const claim = (text, ...from) => ({ text, from });

const evidenceLimit = claim(
  "The check is that the cited evidence exists, not that the claim is right.",
  "the check is that the cited evidence exists, not that the claim is right.",
);

const providers = claim(
  "It runs on your machine and sends data, your conversation text included, to outside providers.",
  "The agent's containers, the runner and their MongoDB run on your machine. These services receive data",
  "your messages, and everything the agent reads while answering",
  "Also the conversation text that memory extraction processes",
);

const status = claim(
  "Status: experimental. Built on MongoDB Atlas Agent Engine, which is in Public Preview and, in its docs' words, \"intended for evaluation and prototyping purposes only\".",
  "Status: experimental. It is built on MongoDB Atlas Agent Engine, which is in Public Preview and, in its docs' words, \"intended for evaluation and prototyping purposes only\".",
);

const missed = claim(
  "Your machine must stay on: nothing is checked while it sleeps or the runner is stopped.",
  "Your machine must stay on: nothing is checked while it sleeps or the runner is stopped",
);

export const copy = {
  name: "MongoDBot",
  title: "MongoDBot watches your Atlas project",
  nav: { label: "Sections", quickstart: "Quickstart", leaves: "What leaves your machine", status: "Status", source: "Source" },
  skip: "Skip to content",

  art: {
    hero: "A small watchkeeper robot with a lantern sits under three glowing towers of documents. Copies travel from the middle tower to the other two, and stars above draw a leaf.",
    dawn: "At sunrise the robot holds out a single page.",
    gate: "The robot holds up one card beside a tower and waits.",
  },

  hero: {
    awake: claim(
      "It watches your Atlas project while you sleep.",
      "It checks without being asked, briefs you every morning",
      "New alerts and findings wait during quiet hours",
    ),
    promise: claim(
      "A brief at 07:00, and it changes nothing until you approve.",
      "| 07:00 in your zone | a morning brief",
      "changes nothing in it until you approve",
    ),
    source: "View on GitHub",
    watchHeading: "Awake on a schedule",
    headline: claim(
      "It watches your Atlas project and changes nothing in it until you approve.",
      "It watches your Atlas project and changes nothing in it until you approve.",
    ),
    subline: claim(
      "A personal agent for one MongoDB Atlas project. It checks without being asked, briefs you every morning, and labels each claim in its answers as measured, documented or inferred.",
      "Atlas only, one project and one cluster.",
      "It checks without being asked, briefs you every morning",
      "A claim is labelled measured or documented only if",
      "[DOCUMENTED]",
      "otherwise it is labelled inferred",
    ),
    limit: evidenceLimit,
    providers,
    providersLink: "See what leaves your machine",
    status,
    action: "Get started",
  },

  dial: {
    title: "A 24-hour dial of the scheduled checks",
    description: claim(
      "Midnight is at the top. Open Atlas alerts are checked every 5 minutes. Events, vitals, backups, node checks and failed logins are read at minutes 2 and 32. The advisor reads at 06:45 and the morning brief runs at 07:00. During quiet hours, 22:00 to 07:00 by default, new alerts and findings wait.",
      "| every 5 minutes | open Atlas alerts |",
      "| at minutes 2 and 32 | Atlas events, cluster vitals, backups, node checks, bursts of failed logins, Atlas secrets about to expire |",
      "| 06:45 in your zone |",
      "| 07:00 in your zone | a morning brief",
      "New alerts and findings wait during quiet hours (22:00 to 07:00 by default).",
    ),
    arc: "quiet hours, findings wait",
    briefTime: "07:00",
    brief: "morning brief",
    advisor: "06:45 advisor",
    handCaption: "The hand shows the time on this device.",
    keys: [
      { mark: "tick", ...claim("Open alerts, every 5 minutes", "| every 5 minutes | open Atlas alerts |") },
      { mark: "dot", ...claim("Events, vitals, backups, node checks and failed logins, at :02 and :32", "| at minutes 2 and 32 | Atlas events, cluster vitals, backups, node checks, bursts of failed logins, Atlas secrets about to expire |") },
      { mark: "diamond", ...claim("Advisor reads, 06:45", "| 06:45 in your zone | suggested and unused indexes") },
      { mark: "brief", ...claim("Morning brief, 07:00", "| 07:00 in your zone | a morning brief") },
      { mark: "night", ...claim("Quiet hours, 22:00 to 07:00 by default: checks run, new alerts and findings wait", "New alerts and findings wait during quiet hours (22:00 to 07:00 by default).", "| every 5 minutes | open Atlas alerts |") },
    ],
    while: claim(
      "While your computer is on and the runner runs.",
      "nothing is checked while it sleeps or the runner is stopped",
    ),
    zone: claim(
      "Times in the zone you set (UTC unless you change it).",
      "| 06:45 in your zone |",
      "optional: an IANA zone, shipped as UTC",
    ),
  },

  pillars: {
    heading: "Four things it does, each with its limit",
    limitLabel: "Limit:",
    items: [
      {
        name: "Comes to you",
        does: claim("Scheduled checks, a 07:00 morning brief and quiet hours.", "Checks run on your machine on a schedule.", "| 07:00 in your zone | a morning brief", "New alerts and findings wait during quiet hours"),
        limit: missed,
      },
      {
        name: "Shows its evidence",
        does: claim("Claims in an answer carry labels. A claim whose cited evidence is not a tool result of that run is removed, and the answer says how many were.", "A claim whose cited evidence is not a tool result of that run is removed before you see the answer, and the answer says how many were removed."),
        limit: evidenceLimit,
      },
      {
        name: "Asks before it changes",
        does: claim("A write proposal becomes a card, and it runs only when you press Approve, with a second credential that only the runner holds.", "you see it as a card on the local chat page, and it runs only when you press Approve", "second credential that only the runner holds"),
        limit: claim("Only on the local chat page, and the agent's process can write the local database.", "Write approval exists only on the local chat page.", "The agent's process can write the whole local database."),
      },
      {
        name: "Follows the preferences you save",
        does: claim("Save a preference with \"Remember:\", remove it with \"Forget: N\", or send /new to start a fresh conversation.", "save a preference with \"Remember:\" and remove it with \"Forget: N\"", "send /new to start a fresh conversation"),
        limit: claim("The platform still records your chat turns and may derive long-term memories from them. Copies already extracted cannot be deleted.", "the platform still records your chat turns and may derive long-term memories from them", "Copies already extracted cannot be deleted"),
      },
    ],
  },

  says: {
    heading: "What it says to you",
    messages: [
      {
        caption: claim("A scheduled check, with invented names.", "A scheduled check, with invented names"),
        body: "Database user report-job is limited to cluster old-cluster, which no longer exists in this project. Fix: delete the user in Atlas (Database Access), or give it a cluster that exists.",
      },
      {
        caption: claim("A diagnosis from the offline trace, with invented data. The model and Atlas are simulated there; the message layout and the check on citations are the shipped code.", "The model and Atlas are simulated there; the message layout and the check on citations are the shipped code"),
        body: `Alert: OUTSIDE_METRIC_THRESHOLD on cluster1, opened 2026-11-21 11:58 UTC+2

MongoDBot finding

Summary: orders_idx_status has had no reads on this node, and the documentation explains what a compound index holds.

Claims:
1. [MEASURED] orders_idx_status has had 0 reads (from mongodb__aggregate)
2. [DOCUMENTED] A compound index holds references to several fields (from Compound Indexes — MongoDB Manual - https://www.mongodb.com/docs/manual/core/indexes/index-types/index-compound/)`,
      },
    ],
    removed: claim(
      "A claim whose cited evidence is not a tool result of that run is removed before you see the answer, and the answer says how many were removed. A quote of your own words needs no tool result.",
      "A claim whose cited evidence is not a tool result of that run is removed before you see the answer, and the answer says how many were removed. A quote of your own words needs no tool result.",
    ),
    limit: evidenceLimit,
  },

  day: {
    heading: "A day of watching",
    intro: claim("Checks run on your machine on a schedule.", "Checks run on your machine on a schedule."),
    providers,
    missed,
    moments: [
      { time: "00:00", title: "The night", rows: [], note: claim("Quiet hours. The checks keep their schedule; new alerts and findings wait.", "New alerts and findings wait during quiet hours", "| every 5 minutes | open Atlas alerts |") },
      { time: "06:45", title: "The advisor reads", rows: ["advisor"] },
      { time: "07:00", title: "Your morning brief", rows: ["brief"], note: claim("Quiet hours end, by default.", "(22:00 to 07:00 by default)") },
      { time: "All day", title: "The steady checks", rows: ["alerts", "sweep", "deadman", "chat"] },
      { time: "22:00", title: "Quiet again", rows: [], note: claim("From here new alerts and findings wait, until 07:00 by default.", "New alerts and findings wait during quiet hours (22:00 to 07:00 by default).") },
    ],
  },

  approve: {
    heading: "It asks before it changes anything",
    how: claim(
      "The agent has no tool that writes to your cluster. It records a write proposal: tool, arguments, target and expected effect. A second model call checks it, you see it as a card on the local chat page, and it runs only when you press Approve, with a second credential that only the runner holds.",
      "The agent has no tool that writes to your cluster. It records a write proposal: tool, arguments, target and expected effect. A second model call checks it, you see it as a card on the local chat page, and it runs only when you press Approve, with a second credential that only the runner holds.",
    ),
    sentinel: "The chat page calls that second model the Sentinel: it checks each proposed change before you see it.",
    limitsHeading: "Where that stops",
    limits: [
      claim("Write approval exists only on the local chat page. With a real Telegram bot the runner neither reviews nor offers write proposals, so none can run.", "Write approval exists only on the local chat page. With a real Telegram bot the runner neither reviews nor offers write proposals, so none can run."),
      claim(
        "The agent's process can write the whole local database. The runner stamps each message it stages and each card it reviews with a key only it holds. A planted or changed message is refused, and a planted or changed card cannot be approved.",
        "The agent's process can write the whole local database.",
        "The runner stamps each message it stages and each card it reviews with a key only it holds. A planted or changed message is refused, and a planted or changed card cannot be approved.",
      ),
      claim(
        "A taken-over agent can still delay or silence the daily review, the morning brief, other findings and the messages queued to you, and change your saved preferences and the conversation recap.",
        "A taken-over agent can still delay or silence the daily review, the morning brief, other findings and the messages queued to you, and change your saved preferences and the conversation recap.",
      ),
      claim(
        "A write runs only when you press Approve on the page, which needs the page's key. Read the tool and its arguments on a card, not only the summary lines.",
        "A write runs only when you press Approve on the page, which needs the page's key. Read the tool and its arguments on a card, not only the summary lines.",
      ),
      claim(
        "The tools that create clusters or projects, load sample data, run stream processing, upgrade your cluster or pause and resume it stay off until you switch them on, and none has been run live by us.",
        "The tools that create clusters or projects, load sample data, run stream processing, upgrade your cluster or pause and resume it stay off until you switch them on, and none has been run live by us.",
      ),
    ],
    card: {
      caption: "An example with invented data. It is a picture, so there is nothing to press, and the view shows two of its four parts.",
      tool: "create-index (example)",
      state: "Waiting for your approval.",
      effect: "Adds an index on status and createdAt to the orders collection.",
      targetLabel: "Where",
      target: "example-project / example-cluster / shop",
      review: "Review",
      opens: "Review opens the whole change in a view of its own. Reject is there from the start; Approve stays marked off, as below, until every part of the change has been on screen.",
      viewTitle: "Review create-index (example)",
      effectLabel: "What it is said to do",
      commandLabel: "Exact command",
      command: `create-index {
  "database": "shop",
  "collection": "orders",
  "definition": [
    {
      "type": "classic",
      "keys": {
        "status": 1,
        "createdAt": -1
      }
    }
  ]
}`,
      reject: "Reject",
      approveWaiting: "Read the whole change to approve: 4 parts not yet shown",
    },
  },

  leaves: {
    heading: "What leaves your machine",
    intro: claim(
      "The agent's containers, the runner and their MongoDB run on your machine. These services receive data; whether the Agent Engine CLI or its containers send anything else has not been measured here.",
      "The agent's containers, the runner and their MongoDB run on your machine. These services receive data; whether the Agent Engine CLI or its containers send anything else has not been measured here",
    ),
    who: "Who",
    what: "What it receives",
    rows: [
      ["Anthropic", claim("Your messages, and everything the agent reads while answering: this can include documents from the watched database, literal values inside slow-query log lines, database user names and access list entries. Also the conversation text that memory extraction processes, and each write proposal for its check.", "your messages, and everything the agent reads while answering: this can include documents from the watched database, literal values inside slow-query log lines, database user names and access list entries. Also the conversation text that memory extraction processes, and each write proposal for its check")],
      ["Google, only if you name a google/ model or give it a Gemini key", claim("Your messages and everything the agent reads while answering, each write proposal for its check, and memory text when memory extraction names Gemini.", "your messages, and everything the agent reads while answering", "when the extraction block names Gemini, and each write proposal for its check")],
      ["Voyage AI", claim("The text long-term memory embeds and searches.", "the text long-term memory embeds and searches")],
      ["Monid, only if you give it a key", claim("Web search queries of up to 500 characters, which the model writes; a query holding an address, id, key, connection string or your project, cluster or database name is not sent, but other values from your data can be; searches run only in your own chat, never in a scheduled diagnosis.", "web search queries of up to 500 characters, which the model writes; a query holding an address, id, key, connection string or your project, cluster or database name is not sent, but other values from your data can be; searches run only in your own chat, never in a scheduled diagnosis")],
      ["MongoDB", claim("Atlas Admin API reads and the two approved removals, what the local MCP server sends to Atlas if you switch it on and connect it, the agent's tool calls to your cluster through the Atlas Managed MCP server, documentation searches and page reads, and the Agent Engine CLI's sign-in and image downloads.", "Atlas Admin API reads and the two approved removals", "what the local MCP server sends to Atlas if you switch it on and connect it", "the agent's tool calls to your cluster through the Atlas Managed MCP server", "documentation searches and page reads", "and the Agent Engine CLI's sign-in and image downloads")],
      ["Telegram, only in real mode or with notices switched on", claim("In real mode every message MongoDBot sends you and you send it; with notices, your chat id and fixed lines that say what kind of thing is on the chat page, never its content.", "in real mode every message MongoDBot sends you and you send it; with notices, your chat id and fixed lines that say what kind of thing is on the chat page, never its content")],
    ],
    warning: claim("If the watched database holds personal or confidential data, assume it can reach the first rows of this table.", "If the watched database holds personal or confidential data, assume it can reach the first rows of this table."),
  },

  quickstart: {
    heading: "Quickstart",
    plan: claim("Plan on creating two Atlas credentials (three if you want approved writes, and usually a fourth for the two removals) and two API keys before the first answer.", "Plan on creating two Atlas credentials (three if you want approved writes, and usually a fourth for the two removals) and two API keys before the first answer."),
    needs: claim(
      "You need Docker, Python 3.11 or later, pnpm 12.30.1, the agentengine CLI 0.1.130 or later (this tree pins SDK 0.11.19), the Atlas CLI 1.58 or later, and two versions of Node.js: 24.22.3 or later, and 10.18.1, under which the runner executes the scheduled checks.",
      "Docker Desktop, or Docker Engine with Compose v2",
      "Python 3.11 or later",
      "Node.js 24.22.3 or later",
      "pnpm 12.30.1",
      "Node.js 10.18.1 as well",
      "The runner executes the scheduled checks under Node.js 10.18.1",
      "This tree pins SDK 0.11.19 and the CLI's runtime image supplies the SDK that runs: use CLI 0.1.130 or later",
      "Atlas CLI 1.58 or later",
    ),
    readme: "This is the short form. The setup guide in the repository has every step, the accounts and keys, and the settings.",
    readmeLink: "Open the setup guide",
    noRepository: "The repository's address is not set on this page yet, so there is nothing to link to.",
    steps: [
      { title: "Clone, install, build", code: "git clone <address of this repository> mongodbot\ncd mongodbot\npnpm install\npnpm run build:mongodbot" },
      { title: "Make the read-only Atlas MCP configuration", text: claim("The agent reaches your cluster through the Atlas Managed MCP server with an MCP configuration of your project. Follow that section of the setup guide.", "The agent reaches your cluster through the Atlas Managed MCP server with an MCP configuration of your project."), section: { anchor: "2-make-the-read-only-atlas-mcp-configuration", label: "Open that section" } },
      { title: "Register the agent", code: "agentengine auth login\ncd agents/mongodbot\nagentengine init" },
      { title: "Start the stack", code: "cp env.sample .env\nchmod 600 .env", then: { text: claim("Fill in .env, then start the stack from the top of the clone.", "Fill in .env", "then start the stack from the top of the clone"), code: "cd ../..\npnpm run local:stack" } },
      { title: "Configure the runner", text: claim("Make the Atlas service account the scheduled checks read with, as this step in the setup guide shows, then fill in values.json and secrets.env.", "The scheduled checks read your project through the Atlas Administration API", "Fill in values.json"), code: "mkdir -p \"$HOME/.mongodbot\"\ncp packages/mongodbot-local/values.example.json \"$HOME/.mongodbot/values.json\"\ncp packages/mongodbot-local/secrets.sample \"$HOME/.mongodbot/secrets.env\"\nchmod 600 \"$HOME/.mongodbot/secrets.env\"" },
      { title: "Run", text: claim("The runner stays in the foreground. In another terminal, print the chat page's address and open it in your browser.", "local:start stays in the foreground", "In another terminal, print the chat page's address and open it in your browser"), warning: claim("The address carries a key that changes at every start; without it the page does not work. Anyone who has that address and can reach the port can chat as you and approve writes. On a remote host, run ssh -N -L 8791:127.0.0.1:8791 <user>@<that host> on your own computer and leave it running while you use the page; do not expose the port.", "The address carries a key that changes at every start; without it the page does not work. Anyone who has that address and can reach the port can chat as you and approve writes. On a remote host, run `ssh -N -L 8791:127.0.0.1:8791 <user>@<that host>` on your own computer and leave it running while you use the page; do not expose the port."), code: "pnpm run local:setup\npnpm run local:start\ncat \"${MONGODBOT_LOCAL_DIR:-$HOME/.mongodbot}/chat-url\"" },
    ],
  },

  status: {
    heading: "Status and licence",
    links: { label: "Repository files", readme: "README", licence: "Licence", security: "Security policy" },
    line: status,
    preview: claim(
      "MongoDB's preview features page says to use such features \"in isolated development environments only, never in production systems or with critical data\". Point it at a project you can afford to experiment with.",
      "MongoDB's preview features page says to use such features \"in isolated development environments only, never in production systems or with critical data\". Point it at a project you can afford to experiment with.",
    ),
    cloud: claim("Cloud deployment is untested.", "Cloud deployment is untested."),
    costs: claim("You pay your own providers. Nothing here caps spending in money.", "You pay your own providers", "Nothing here caps spending in money"),
    licence: claim(
      "Apache License 2.0. Some files are adapted or copied from MongoDB's public mongodb/agents and mongodb/agent-skills repositories and say so in their headers or in agents/mongodbot/skills/VENDORED.md.",
      "Apache License 2.0",
      "Some files are adapted or copied from MongoDB's public mongodb/agents (Apache-2.0) and mongodb/agent-skills (Apache-2.0) and say so in their headers or in agents/mongodbot/skills/VENDORED.md",
    ),
  },
};
