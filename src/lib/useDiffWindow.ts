import { useLayoutEffect, useMemo, useRef, useState } from 'react';

const BUFFER = 18;

// Measured heights are in the scroll container's CSS pixels, including when
// #root has a zoom preference. Offset i is the top of logical row i.
function rowAt(offsets: Float64Array, y: number) {
  let low = 0;
  let high = offsets.length - 1;
  while (low + 1 < high) {
    const mid = (low + high) >>> 1;
    if (offsets[mid] <= y) low = mid;
    else high = mid;
  }
  return low;
}

export function useDiffWindow(estimates: Float64Array, wrapped: boolean, raw: boolean) {
  const viewport = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState({ first: 0, from: 0, to: 64, top: 0, bottom: 0 });
  const layout = useMemo(() => {
    const offsets = new Float64Array(estimates.length + 1);
    for (let i = 0; i < estimates.length; i++) offsets[i + 1] = offsets[i] + estimates[i];
    return { offsets, heights: estimates.slice(), width: 0, maxWidth: 0, wrapped, y: 0,
      jump: null as number | null, atEnd: false };
  }, [estimates]);
  const { offsets, heights } = layout;
  const end = estimates.length;
  const pending = useRef<number | null>(null);

  function update(y: number) {
    const node = viewport.current;
    if (!node) return;
    const height = node.clientHeight || 500;
    const first = rowAt(offsets, y);
    const from = Math.max(0, first - BUFFER);
    const to = Math.min(end, rowAt(offsets, y + height) + BUFFER + 1);
    const top = offsets[from];
    const bottom = offsets[end] - offsets[to];
    layout.y = y;
    setRange((old) => old.first === first && old.from === from && old.to === to && old.top === top && old.bottom === bottom
      ? old : { first, from, to, top, bottom });
  }

  function alignedTop(index: number, height: number) {
    return Math.max(0, offsets[index] - Math.max(0, height - heights[index]) / 3);
  }

  function go(index: number) {
    const node = viewport.current;
    if (!node) return;
    const top = offsets[index];
    const bottom = offsets[index + 1];
    layout.jump = null;
    if (top < node.scrollTop || bottom > node.scrollTop + node.clientHeight) {
      // An offscreen jump uses estimates. When the new rows are measured,
      // anchor the requested row itself, even if the rows above wrap.
      if (index < range.from || index >= range.to) layout.jump = index;
      node.scrollTop = alignedTop(index, node.clientHeight);
    }
    node.scrollLeft = 0;
    update(node.scrollTop);
  }

  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node || raw) return;
    node.scrollTop = layout.y;
    update(node.scrollTop);
    const scroll = () => {
      layout.atEnd = node.scrollTop > 0 && node.scrollHeight - node.clientHeight - node.scrollTop < 2;
      update(node.scrollTop);
    };
    node.addEventListener('scroll', scroll, { passive: true });
    return () => node.removeEventListener('scroll', scroll);
  }, [layout, raw]);

  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node || raw) return;
    // Apply a correction after the spacers have changed, so the browser
    // cannot clamp jumps to the old scroll height at the end of the patch.
    if (pending.current !== null) {
      node.scrollTop = pending.current;
      pending.current = null;
      update(node.scrollTop);
    }
    const code = node.firstElementChild as HTMLElement;
    const observer = new ResizeObserver((entries) => {
      const y = node.scrollTop;
      const anchor = rowAt(offsets, y);
      const inside = y - offsets[anchor];
      const atEnd = layout.atEnd || (y > 0 && node.scrollHeight - node.clientHeight - y < 2);
      let first = end;
      if (layout.width !== node.clientWidth || wrapped !== layout.wrapped) {
        layout.width = node.clientWidth;
        layout.wrapped = wrapped;
        layout.maxWidth = 0;
        code.style.minWidth = '';
        heights.set(estimates);
        first = 0;
      }
      for (const entry of entries) {
        if (entry.target === node) continue;
        const index = Number((entry.target as HTMLElement).dataset.diffRow);
        const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
        if (height > 0 && Math.abs(height - heights[index]) > 0.01) {
          heights[index] = height;
          first = Math.min(first, index);
        }
      }
      if (!wrapped && code.scrollWidth > layout.maxWidth) {
        layout.maxWidth = code.scrollWidth;
        code.style.minWidth = layout.maxWidth + 'px';
      }
      for (let i = first; i < end; i++) offsets[i + 1] = offsets[i] + heights[i];
      const maxTop = Math.max(0, offsets[end] - node.clientHeight);
      const jump = layout.jump;
      layout.jump = null;
      const target = jump !== null ? Math.min(maxTop, alignedTop(jump, node.clientHeight))
        : atEnd ? maxTop : offsets[anchor] + Math.min(inside, heights[anchor] - 1);
      layout.atEnd = target > 0 && maxTop - target < 2;
      if (Math.abs(target - y) > 0.5) {
        node.scrollTop = target;
        if (Math.abs(target - node.scrollTop) > 1) pending.current = target;
      }
      update(target);
    });
    observer.observe(node);
    for (const row of Array.from(code.children)) {
      if (row.hasAttribute('data-diff-row')) observer.observe(row);
    }
    return () => observer.disconnect();
  }, [layout, range, raw, wrapped]);

  return { viewport, first: range.first, from: range.from, to: range.to,
    padding: { paddingTop: range.top, paddingBottom: range.bottom },
    go, firstVisible: () => rowAt(offsets, viewport.current?.scrollTop ?? 0) };
}
