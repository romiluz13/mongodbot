// Geometry shared by the SVG dial and the 3D dial, so both draw the same marks. Angles are degrees clockwise from midnight at the top.
import { schedule } from "./schedule.mjs";

export const colors = { paper: "#F3F8F5", ink: "#001E2B", night: "#023430", amber: "#00684A", signal: "#00ED64", line: "#CFE0D8" };

export const radius = { bandIn: 118, bandOut: 198, tickIn: 176, tickOut: 192, dot: 161, advisor: 146, arc: 130, briefOut: 205, numeral: 217, handIn: 150 };

const minuteOf = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
export const angleOf = (minute) => (minute / 1440) * 360;

const quietFrom = minuteOf(schedule.quiet.start);
const quietTo = minuteOf(schedule.quiet.end);
export const isQuiet = (minute) => (quietFrom > quietTo ? minute >= quietFrom || minute < quietTo : minute >= quietFrom && minute < quietTo);

export const quietArc = { from: angleOf(quietFrom), sweep: angleOf((quietTo - quietFrom + 1440) % 1440) };

const mark = (minute) => ({ angle: angleOf(minute), quiet: isQuiet(minute) });

export const alertMarks = Array.from({ length: 1440 / schedule.alertEveryMinutes }, (_, i) => mark(i * schedule.alertEveryMinutes));
export const sweepMarks = Array.from({ length: 24 }, (_, hour) => schedule.sweepMinutes.map((m) => mark(hour * 60 + m))).flat();
export const advisorMark = mark(minuteOf(schedule.advisorAt));
export const briefMark = mark(minuteOf(schedule.briefAt));

export function point(r, angle) {
  const a = (angle * Math.PI) / 180;
  return [Number((r * Math.sin(a)).toFixed(2)), Number((-r * Math.cos(a)).toFixed(2))];
}
