/**
 * Copyright 2026 MongoDB, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// Which sentences say that one thing brought about another. What the validator does with one is in resultValidator.test.ts.
// Every name and number is invented.

import { expect, it } from "vitest";

import { namesCause } from "./causeWords.js";

it.each([
  "The scan is overloading the primary.",
  "The nightly report overloads the disk.",
  "CPU is high since the query scans everything.",
  "Reads are slow, since no index covers them.",
  "The scan is to blame.",
  "The new query drove CPU to 91%.",
  "Traffic is driving the queue up.",
  "\u05d4\u05e2\u05d5\u05de\u05e1 \u05e0\u05d5\u05d1\u05e2 \u05de\u05d4\u05e1\u05e8\u05d9\u05e7\u05d4.",
  "\u05d4\u05e2\u05d5\u05de\u05e1 \u05e2\u05dc\u05d4 \u05e2\u05e7\u05d1 \u05d4\u05e1\u05e8\u05d9\u05e7\u05d4.",
  "CPU rose \u05d1\u05d2\u05dc\u05dc \u05d4\u05e1\u05e8\u05d9\u05e7\u05d4.",
  "\u05d4\u05d0\u05d9\u05d8\u05d9\u05d5\u05ea \u05e0\u05d2\u05e8\u05de\u05d4 \u05e2\u05dc \u05d9\u05d3\u05d9 \u05d4\u05e1\u05e8\u05d9\u05e7\u05d4.",
  "The spike results from the scan.",
  "The spike resulted from 20 parallel scans.",
  "The primary election was triggered by a restart.",
  "The restart triggered an election.",
  "No restart happened, and the scan caused the spike.",
  "No election was seen, the deploy caused the spike.",
  "The spike was unclear at first, but the scan caused it.",
  "The slowdown is due to the scan.",
  "The lag is due to complete collection scans.",
  "The spike was triggered on shard-00-01 by the nightly report.",
  "The election was triggered at 02:07 by the disk filling up.",
  "The scans overload the primary.",
  "CPU remains high since the query scans everything.",
])("names a cause: %s", (text) => {
  expect(namesCause(text)).toBe(true);
});

it.each([
  "The explain returned 20 results from the orders collection.",
  "The query returns results from orders.",
  "A primary election was triggered at 02:07.",
  "The job was triggered on 19 Dec.",
  "No election, restart or deploy caused the spike.",
  "No election, no restart and no deploy caused the spike.",
  "It is unclear what caused the spike.",
  "It is not known what caused the spike.",
  "What caused the spike is unknown.",
  "The build is due to begin at 02:00.",
  "The backup is due to complete tonight.",
  "\u05d4\u05de\u05e2\u05e7\u05d1 \u05e4\u05e2\u05d9\u05dc.",
  "\u05d4\u05d2\u05d9\u05d1\u05d5\u05d9 \u05d4\u05d0\u05d7\u05e8\u05d5\u05df \u05e2\u05e7\u05d1\u05d9.",
  "The count runs since 19 Dec.",
  "The index has 0 uses since the last restart.",
  "The node is up since the restart.",
  "The alert is open since 14:02.",
  "It has grown since the query was added.",
  "The disk is on drive D.",
  "The driver reconnects at once.",
  "The server is not overloaded.",
  "The scan is not to blame.",
  "The scan is not slowing the primary.",
  "What is driving the queue is unknown.",
  "CPU is high since the last deploy that uses the new index.",
  "The hosts drove 20 connections each.",
  "The balancer is driving no migrations.",
  "The build is due to run nightly.",
])("names none: %s", (text) => {
  expect(namesCause(text)).toBe(false);
});

it.each([
  "\u05d4\u05e9\u05d0\u05d9\u05dc\u05ea\u05d4 \u05d2\u05d5\u05e8\u05de\u05ea \u05dc\u05e2\u05d5\u05de\u05e1.",
  "\u05d4\u05e1\u05e8\u05d9\u05e7\u05d5\u05ea \u05d2\u05d5\u05e8\u05de\u05d5\u05ea \u05dc\u05e2\u05d5\u05de\u05e1.",
  "\u05d4\u05de\u05e2\u05d1\u05d3 \u05e2\u05de\u05d5\u05e1 \u05d1\u05e9\u05dc \u05e1\u05e8\u05d9\u05e7\u05d4 \u05de\u05dc\u05d0\u05d4.",
  "\u05d4\u05de\u05e2\u05d1\u05d3 \u05e2\u05de\u05d5\u05e1 \u05de\u05e9\u05d5\u05dd \u05e9\u05d4\u05e9\u05d0\u05d9\u05dc\u05ea\u05d4 \u05e1\u05d5\u05e8\u05e7\u05ea.",
  "The missing index made the lookup slow.",
  "The scan did not end, and it is the reason CPU is high.",
  "That query is the main reason CPU is high.",
  "The report-export query is behind the CPU spike.",
  "CPU has been high since the export scans orders.",
  "The full scan pushes CPU to 91%.",
  "The election led to slow writes.",
  "The disk filling up led to a new primary.",
  "The lag is due to rotated keys.",
  "The deploy triggered 1,500 slow queries.",
  "The missing index explains the scan.",
])("names a cause too: %s", (text) => {
  expect(namesCause(text)).toBe(true);
});

it.each([
  "The election led to a new primary.",
  "The key is due to rotate on 1 January.",
  "The query triggered 1,500 slow log lines.",
  "The plan explains nothing about the wait.",
  "\u05d4\u05e1\u05e8\u05d9\u05e7\u05d4 \u05dc\u05d0 \u05d2\u05d5\u05e8\u05de\u05ea \u05dc\u05e2\u05d5\u05de\u05e1.",
  "\u05d4\u05e7\u05e8\u05d9\u05d0\u05d4 \u05de\u05e8\u05d0\u05d4 \u05db\u05d9 \u05d4\u05de\u05e2\u05d1\u05d3 \u05e2\u05de\u05d5\u05e1.",
  "The build made no query slow.",
  "The restart made the slow log start again.",
  "The scan is not the reason CPU is high.",
  "42 is the reason code of the event.",
  "The secondary is behind the primary by 5 s.",
  "The node has been up since the last restart.",
  "The app pushes results to a queue.",
])("names none either: %s", (text) => {
  expect(namesCause(text)).toBe(false);
});
