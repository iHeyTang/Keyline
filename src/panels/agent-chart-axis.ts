import type { SceneGroup, SceneText, Spec, View } from "vega";

const labelGap = 10; // CSS pixels between the actual edges of adjacent labels
const visibleTicks = "keylineVisibleXTicks";

type TickLabel = SceneText & { datum: { tickIndex: number } };

function fitLabels(labels: TickLabel[]) {
  const ordered = labels.filter(label => label.text && label.bounds.x2 > label.bounds.x1)
    .sort((a, b) => a.x - b.x);
  if (ordered.length < 2 || ordered.every((label, i) =>
    !i || label.bounds.x1 - ordered[i - 1].bounds.x2 >= labelGap)) return;

  const first = ordered[0];
  const last = ordered[ordered.length - 1];
  const narrowest = ordered.reduce((min, label) => Math.min(min, label.bounds.x2 - label.bounds.x1), Infinity);
  const capacity = Math.floor((last.bounds.x2 - first.bounds.x1 + labelGap) / (narrowest + labelGap));
  // Sample the whole displayed range. Adjacent steps differ by at most one tick.
  for (let count = Math.min(capacity, ordered.length - 1); count >= 2; count--) {
    const indices = [first.datum.tickIndex];
    let right = first.bounds.x2;
    for (let i = 1; i < count; i++) {
      const label = ordered[Math.round(i * (ordered.length - 1) / (count - 1))];
      if (label.bounds.x1 < right + labelGap) break;
      indices.push(label.datum.tickIndex);
      right = label.bounds.x2;
    }
    if (indices.length === count) return indices;
  }
  return [first.datum.tickIndex];
}

export function prepareXAxis(spec: Spec) {
  const axis = spec.axes?.find(axis => (axis.orient === "top" || axis.orient === "bottom") && axis.labels !== false);
  if (!axis || axis.labelOverlap === false) return;

  // Let Vega generate and format its normal ticks. Only their label visibility changes.
  (spec.signals ??= []).push({ name: visibleTicks, value: null });
  axis.labelOverlap = false;
  const encode = axis.encode ??= {};
  const labels = encode.labels ??= {};
  const update = labels.update ??= {};
  update.opacity = { signal: `!${visibleTicks} || ${visibleTicks}[datum.tickIndex] ? 1 : 0` };

  return async (view: View) => {
    const axes = (view.data("root") as SceneGroup[]).flatMap(root =>
      root.items.filter(mark => mark.role === "axis").flatMap(mark => mark.items));
    const group = axes.find(group => (group.datum as { scale?: string } | undefined)?.scale === axis.scale
      && group.items.some(mark => mark.role === "axis-label"));
    const marks = group?.items.find(mark => mark.role === "axis-label");
    if (!marks) return;
    const selected = fitLabels(marks.items as unknown as TickLabel[]);
    if (selected) {
      const visible: boolean[] = [];
      for (const index of selected) visible[index] = true;
      await view.signal(visibleTicks, visible).runAsync();
    }
  };
}
