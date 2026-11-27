import { fitWidth, MEASURE, textWidth } from "./terminal.ts";

const LEAD = /^ */;
// Two spaces or more, since a description has single spaces of its own.
const SECOND_COLUMN = /^ *\S.*? {2,}(?=\S)/;

const columnOf = (line: string) =>
  (SECOND_COLUMN.exec(line) ?? LEAD.exec(line))?.[0].length ?? 0;

// Help as a terminal shows it: at most 80 columns, or the terminal's
// width when that's narrower, and as written when piped, since a program
// reads whole lines. A paragraph with a line too wide is joined, then
// wrapped at words, so an option's description wraps as one, under its
// second column; on a terminal too narrow for that column, or with a
// word too long for it, the description goes under the option instead.
// terminal.ts's fitTerminal wraps each line alone, which leaves a
// description ragged.
export function fitHelp(
  text: string,
  terminal: boolean,
  columns: number | undefined,
): string {
  if (!terminal) return text;
  const width = Math.min(MEASURE, columns || MEASURE);
  // A line continues its paragraph only when it starts where the
  // paragraph's first line has its text: under the description, or at
  // the margin.
  const paragraphs: string[][] = [];
  for (const line of text.split("\n")) {
    const current = paragraphs.at(-1);
    const first = current?.[0];
    const continues =
      current !== undefined &&
      first !== undefined &&
      line.trim() !== "" &&
      (current.at(-1) ?? "").trim() !== "" &&
      (LEAD.exec(line)?.[0].length ?? 0) === columnOf(first);
    if (continues) current.push(line);
    else paragraphs.push([line]);
  }
  return paragraphs
    .flatMap((lines) => {
      if (lines.every((line) => textWidth(line) <= width)) return lines;
      const [first = "", ...rest] = lines;
      const joined = [first, ...rest.map((line) => line.trim())].join(" ");
      const column = columnOf(first);
      const lead = LEAD.exec(first)?.[0].length ?? 0;
      const description = joined.slice(column);
      const longest = Math.max(...description.split(" ").map(textWidth));
      // Past half the width, the column would leave too little room.
      const fits = column <= width / 2 && column + longest <= width;
      if (column === lead || fits) return [fitWidth(joined, width)];
      const indent = " ".repeat(lead + 4);
      return [
        first.slice(0, column).trimEnd(),
        fitWidth(`${indent}${description}`, width),
      ];
    })
    .join("\n");
}
