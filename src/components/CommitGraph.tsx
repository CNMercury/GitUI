import type { GraphLayout } from '../lib/graph';

export const GRAPH_ROW_HEIGHT = 68;

export function graphMetrics(maxLane: number) {
  const spacing = maxLane > 8 ? Math.max(11, 150 / maxLane) : 22;
  return { spacing, width: Math.ceil(26 + Math.max(0, maxLane) * spacing + 26) };
}

function colorClass(lane: number) {
  return 'graph-color-' + (((lane % 7) + 7) % 7);
}

function edgePath(x1: number, y1: number, x2: number, y2: number) {
  if (Math.abs(x1 - x2) < 0.1) return 'M ' + x1 + ' ' + y1 + ' L ' + x2 + ' ' + y2;
  const curve = Math.min(64, Math.max(22, (y2 - y1) * 0.5));
  return 'M ' + x1 + ' ' + y1 + ' C ' + x1 + ' ' + (y1 + curve) + ' ' + x2 + ' ' + (y2 - curve) + ' ' + x2 + ' ' + y2;
}

export function CommitGraph({
  layout,
  rowHeight = GRAPH_ROW_HEIGHT,
  selectedIndex = -1,
  headIndex = -1,
}: {
  layout: GraphLayout;
  rowHeight?: number;
  selectedIndex?: number;
  headIndex?: number;
}) {
  const metrics = graphMetrics(layout.maxLane);
  const dense = rowHeight < 50;
  const scale = dense ? 0.68 : 1;
  const xOf = (lane: number) => 26 + lane * metrics.spacing;
  const yOf = (row: number) => row * rowHeight + rowHeight / 2;
  const height = Math.max(1, layout.lanes.length * rowHeight);
  const mergeRows = new Set<number>();
  for (const edge of layout.edges) if (edge.parentIndex > 0) mergeRows.add(edge.fromRow);
  return (
    <svg
      className="commit-graph"
      width={metrics.width}
      height={height}
      viewBox={'0 0 ' + metrics.width + ' ' + height}
      aria-hidden="true"
      focusable="false"
      preserveAspectRatio="none"
      style={{ height: '100%', width: metrics.width }}
    >
      <g>
        {layout.edges.map((edge, index) => (
          <path
            key={index}
            d={edgePath(xOf(edge.fromLane), yOf(edge.fromRow), xOf(edge.toLane), yOf(edge.toRow))}
            className={'graph-edge ' + colorClass(edge.colorIndex)}
            style={{ strokeWidth: dense ? 1.4 : 1.9 }}
          />
        ))}
      </g>
      <g>
        {layout.lanes.map((lane, row) => {
          const isMerge = mergeRows.has(row);
          const selected = row === selectedIndex;
          const isHead = row === headIndex;
          const base = (isMerge ? 6.7 : 5.2) * scale;
          return (
            <g key={row} transform={'translate(' + xOf(lane) + ' ' + yOf(row) + ')'}>
              {selected ? <circle className={'graph-halo ' + colorClass(lane)} r={(isMerge ? 12 : 10.4) * scale} /> : null}
              {isHead ? <circle className={'graph-head-ring ' + colorClass(lane)} r={(base + 3.2) * (dense ? 1.1 : 1)} /> : null}
              <circle className={'graph-node ' + colorClass(lane)} r={base} style={{ strokeWidth: (dense ? 1.5 : 2.15) }} />
              {isMerge ? <circle className={'graph-inner ' + colorClass(lane)} r={2.6 * scale} /> : null}
            </g>
          );
        })}
      </g>
    </svg>
  );
}
