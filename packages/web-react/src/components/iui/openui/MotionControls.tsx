import { defineComponent, reactive, useIsStreaming, useStateField } from "@openuidev/react-lang";
import { z } from "zod";
import type { StateField } from "@openuidev/lang-core";
import { DragDiagram } from "./DragDiagram";
import { Scene3D } from "./Scene3D";
import { Timeline } from "./Timeline";

const label = z.string().max(240);
export const timeline = defineComponent({
  name: "Timeline", description: "Continuous finite sweep of a numeric variable",
  props: z.object({
    value: reactive(z.number()), title: label, from: z.number(), to: z.number(),
    durationMs: z.number().optional(), unit: z.string().max(32).optional(),
  }),
  component: function Sweep({ props, statementId }) {
    const field = useStateField(statementId ?? "Timeline", props.value);
    const streaming = useIsStreaming();
    if (!field.isReactive || field.value == null) return null;
    return <Timeline {...props} streaming={streaming} current={field.value} change={field.setValue} />;
  },
});

// Two independent state references, not two fields with a shared component id.
// Never write either default on mount, or a late streaming sibling could erase an edit.
function usePair(id: string, first: StateField<number>, second: StateField<number>) {
  const x = useStateField(id + ".a", first);
  const y = useStateField(id + ".b", second);
  if (!x.isReactive || !y.isReactive || !Number.isFinite(x.value) || !Number.isFinite(y.value)) return null;
  return {
    x: x.value, y: y.value,
    change: (a: number, b: number) => {
      if (a !== x.value) x.setValue(a);
      if (b !== y.value) y.setValue(b);
    },
  };
}

export const dragDiagram = defineComponent({
  name: "DragDiagram", description: "Drag one bound point on a vector diagram",
  props: z.object({
    x: reactive(z.number()), y: reactive(z.number()), title: label,
    marks: z.array(z.unknown()).max(24), note: label.optional(),
  }),
  component: function Drag({ props, statementId }) {
    const point = usePair(statementId ?? "DragDiagram", props.x, props.y);
    return point ? <DragDiagram {...props} {...point} /> : null;
  },
});

export const scene3D = defineComponent({
  name: "Scene3D", description: "Inspect local orthographic 3D solids",
  props: z.object({
    yaw: reactive(z.number()), pitch: reactive(z.number()), title: label,
    shapes: z.array(z.unknown()).min(1).max(16), note: label.optional(),
  }),
  component: function Orbit({ props, statementId }) {
    const camera = usePair(statementId ?? "Scene3D", props.yaw, props.pitch);
    return camera ? <Scene3D {...props} yaw={camera.x} pitch={camera.y} change={camera.change} /> : null;
  },
});
