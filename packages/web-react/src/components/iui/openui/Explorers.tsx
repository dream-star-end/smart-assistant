import { defineComponent, reactive, useStateField } from "@openuidev/react-lang";
import { z } from "zod";
import { CompareTrend } from "./Visuals";
import { Walkthrough } from "./Walkthrough";
import { Playback } from "./Playback";

const label = z.string().max(240);
const steps = z.array(label).min(2).max(6);
const amounts = z.array(z.number()).min(2).max(24);

// The selected index is one-based everywhere: SDK slot, captions, keyboard and ARIA.
// A declarative binding lets a diagram, plot and other outputs share the same state.
export const walkthrough = defineComponent({
  name: "Walkthrough", description: "Explore linked stages",
  props: z.object({ value: reactive(z.number()), title: label, labels: steps, details: steps }),
  component: function Stage({ props, statementId }) {
    const field = useStateField(statementId ?? "Walkthrough", props.value);
    if (!field.isReactive || field.value == null) return null;
    const { title, labels, details } = props;
    if (!steps.safeParse(labels).success || !steps.safeParse(details).success || labels.length !== details.length ||
      !Number.isInteger(field.value) || field.value < 1 || field.value > labels.length) {
      return <div className="text-meta text-muted">步骤与说明不匹配，暂时无法演示。</div>;
    }
    return <Walkthrough {...{ title, labels, details }} current={field.value} change={field.setValue} />;
  },
});

export const compareTrend = defineComponent({
  name: "CompareTrend", description: "Compare two series at a shared sample",
  props: z.object({
    value: reactive(z.number()), title: label, labels: z.array(label).min(2).max(24),
    first: label, left: amounts, second: label, right: amounts, unit: z.string().max(32).optional(),
  }),
  component: function Comparison({ props, statementId }) {
    const field = useStateField(statementId ?? "CompareTrend", props.value);
    if (!field.isReactive || field.value == null) return null;
    const { title, labels, first, left, second, right, unit } = props;
    return <CompareTrend {...{ title, labels, first, left, second, right, unit }} current={field.value} change={field.setValue} />;
  },
});

export const playback = defineComponent({
  name: "Playback", description: "Play a bounded linked experiment",
  props: z.object({
    value: reactive(z.number()), title: label, labels: z.array(label).min(2).max(24),
    details: z.array(label).min(2).max(24), stepMs: z.number().optional(),
  }),
  component: function Animation({ props, statementId }) {
    const field = useStateField(statementId ?? "Playback", props.value);
    if (!field.isReactive || field.value == null) return null;
    return <Playback {...props} current={field.value} change={field.setValue} />;
  },
});
