// All words on the home page. A `claim` is a statement about the product; `from` holds the README or docs text it rests
// on, and test/page.test.mjs fails when that text is no longer there, or when the page grows past its word budget.
import { AFTER, DOCUMENTS } from "./story.mjs";

const claim = (text, ...from) => ({ text, from });
const number = (value) => value.toLocaleString("en-US");

export const copy = {
  name: "MongoDBot",
  title: "MongoDBot: Your always-on MongoDB engineer.",
  description: claim(
    "It watches your Atlas project and changes nothing in it until you approve.",
    "It watches your Atlas project and changes nothing in it until you approve.",
  ),
  skip: "Skip to content",
  pause: "Pause motion",
  play: "Play motion",

  hero: {
    heading: claim("Your always-on MongoDB engineer.", "Your always-on MongoDB engineer."),
    lede: claim(
      "Open source. It finds problems in your Atlas project, asks before it changes anything there, and briefs you every morning.",
      "Apache License 2.0",
      "It watches your Atlas project and changes nothing in it until you approve.",
      "It checks without being asked, briefs you every morning",
    ),
    action: "Get it",
    demo: "Try the demo",
    source: "GitHub",
  },
  watch: {
    heading: claim("All night, it checks.", "It checks without being asked"),
    text: claim("Alerts every 5 minutes. Disks, backups and failed logins every 30.", "| every 5 minutes | open Atlas alerts |", "| at minutes 2 and 32 | Atlas events, cluster vitals, backups, node checks, bursts of failed logins"),
  },
  find: {
    number: number(DOCUMENTS),
    heading: "documents read to return one.",
    text: claim("It finds the slow query, opens MongoDB’s own skill for it, and shows its evidence.", "suggested and unused indexes, slow queries", "A diagnosis opens with the [MongoDB skill]", "### 🔍 Shows its evidence"),
    example: "Example",
  },
  ask: {
    heading: claim("Then it asks.", "it runs only when you press Approve"),
    card: { tool: "Create an index", target: "shop.orders", keys: "{ status: 1, createdAt: -1 }", approve: "Approve", approved: "Approved" },
    before: "Go on. Press it.",
    number: number(AFTER),
    after: "documents read now.",
  },
  brief: {
    heading: claim("At 07:00, you know.", "| 07:00 in your zone | a morning brief"),
    // The demo's brief, shortened. The first line depends on the reader's answer to the card.
    title: "Example brief, cluster1",
    waiting: "Still open: slow query on shop.orders, index suggested.",
    done: `Index follow-up, shop.orders: documents read per run, ${number(DOCUMENTS)} to ${number(AFTER)}.`,
    rest: ["Disk 38%, memory 62%, CPU 7%.", "Newest backup 1.6 h old. 3 of 3 nodes answer."],
  },
  learned: {
    heading: "Also on its watch",
    optional: "optional",
    items: [
      { ...claim("What changed this week", "it lists the findings, Atlas events, approved and declined changes of the last hours, up to a week") },
      { ...claim("Disks on course to fill up", "a disk on course to reach 90% within 30 days") },
      { ...claim("Secrets about to expire", "an Atlas secret it can see is within 14 days of expiring") },
      { ...claim("Whether an index helped", "whether the index's main query does less work per run") },
      { ...claim("Index trials on a sample", "tries the index on a sample"), optional: true },
      { ...claim("A weekly schema checkup", "MongoDBot checks one subject, in turn schema, queries, search and connections"), optional: true },
    ],
  },
  get: {
    heading: "Give it the night shift.",
    code: "git clone <address of this repository> mongodbot\ncd mongodbot\npnpm install\npnpm run onboard",
    copy: "Copy",
    copied: "Copied",
    setup: "Setup guide",
    noRepository: "The repository's address is not set on this page yet.",
    small: claim(
      "Experimental, on a Public Preview: use a test project. Your machine must stay on, and what it reads goes to outside AI providers.",
      "**Status: experimental.** It is built on",
      "which is in Public Preview",
      "Point it at a project you can afford to experiment with.",
      "your machine must stay on: nothing is checked while it sleeps or the runner is stopped",
      "It runs on your machine and sends data, your conversation text included, to",
      "your messages, and everything the agent reads while answering",
    ),
    leaves: "What leaves your machine",
    licence: "Apache 2.0",
  },
};
