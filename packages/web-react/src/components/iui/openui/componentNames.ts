// Pure component-name registry shared by the static snapshot evaluator and tests.
// Zero React, DOM, CSS, or Zod dependencies so `toMarkdown.ts` never pulls `library.tsx`.
export const OPENUI_COMPONENT_NAMES = [
  "Experiment",
  "Diagram",
  "Col",
  "Row",
  "Card",
  "Grid",
  "AdaptiveLayout",
  "DataView",
  "Title",
  "Text",
  "Caption",
  "Badge",
  "Outcome",
  "Metric",
  "Meter",
  "UnitGrid",
  "Trend",
  "Bars",
  "Breakdown",
  "Walkthrough",
  "CompareTrend",
  "Playback",
  "Scenario",
  "MediaCanvas",
  "Timeline",
  "DragDiagram",
  "Scene3D",
  "VisualSheet",
  "Lab",
  "Cinema",
  "Science",
  "ScienceBoard",
  "Slider",
  "NumberInput",
  "Select",
  "Segments",
  "Toggle",
  "Checkbox",
  "ResetButton",
] as const;

export type OpenUiComponentName = (typeof OPENUI_COMPONENT_NAMES)[number];

const registry: Record<string, true> = Object.create(null);
for (const name of OPENUI_COMPONENT_NAMES) {
  registry[name] = true;
}

export const OPENUI_COMPONENTS: Readonly<Record<string, true>> = Object.freeze(registry);
