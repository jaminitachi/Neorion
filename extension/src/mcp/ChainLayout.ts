import type { QueryRow as Row } from './Graph';

type Unit = { row: Row; members: Row[]; pinned: boolean };
// `shown`: unpinned source rows listed one by one; `kept`: unpinned rows (single or summary) left in the layout.
export type ChainLayout = { rows: Row[]; shown: number; kept: number };

// A wrapper chain never loses its tail to the output cap: pinned rows (the handler) and the layers nearest the handler
// always stay. Layouts come in decreasing detail: every row; then each run of rows sharing a fold group (the parameters
// of one dependency) as its one summary row; then more and more rows elided from the middle, about a third of the
// remaining rows kept before the gap and the rest after it, with a marker in the gap. Layouts with more rows than
// `maxRows` (the marker not counted) are skipped. When every row fits within `maxRows`, that full layout is the only one:
// rows are folded or elided for the row count alone, never for the output bytes.
export function chainLayouts(rows: Row[], maxRows: number, render: (row: Row) => Row | undefined): ChainLayout[] {
  const singles = rows.map(row => ({ row, members: [row], pinned: !!row.pinned }));
  const units: Unit[] = [];
  for (let start = 0; start < rows.length;) {
    const fold = rows[start].fold;
    let end = start + 1;
    while (fold && end < rows.length && rows[end].fold?.group === fold.group) end++;
    const members = rows.slice(start, end);
    const summary = members.length > 1 && render({ text: fold!.summary, files: [...new Set(members.flatMap(row => row.files))] });
    if (summary) units.push({ row: summary, members, pinned: false });
    else units.push(...singles.slice(start, end));
    start = end;
  }
  const layout = (list: Unit[], elide: number): ChainLayout => {
    const open = list.filter(unit => !unit.pinned);
    const kept = open.length - elide;
    const head = Math.floor(kept / 3);
    const gap = new Set(open.slice(head, head + elide));
    const before = open[head - 1]?.members.at(-1)?.ordinal;
    const after = open[head + elide]?.members[0].ordinal;
    const count = [...gap].reduce((sum, unit) => sum + unit.members.length, 0);
    const marker: Row = { text: `# elided: ${count} row${count === 1 ? '' : 's'} ` + (before === undefined
      ? `before ${after === undefined ? 'the handler' : `#${after}`}`
      : `between #${before} and ${after === undefined ? 'the handler' : `#${after}`}`), files: [], elision: true };
    const result: Row[] = [];
    let shown = 0;
    for (const unit of list) {
      if (gap.has(unit)) {
        if (result.at(-1) !== marker) result.push(marker);
        continue;
      }
      result.push(unit.row);
      if (!unit.pinned && unit.members.length === 1) shown++;
    }
    return { rows: result, shown, kept };
  };
  const layouts = [layout(singles, 0)];
  if (rows.length <= maxRows) return layouts;
  const open = units.filter(unit => !unit.pinned).length;
  for (let elide = 0; elide <= open; elide++) {
    if (elide || units.length !== singles.length) layouts.push(layout(units, elide));
  }
  return layouts.filter(entry => entry.rows.filter(row => !row.elision).length <= maxRows);
}
