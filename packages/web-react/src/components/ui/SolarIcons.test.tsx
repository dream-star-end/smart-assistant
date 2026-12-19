import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SOLAR_ICON_NAMES, SolarIcon, type SolarIconName } from "./SolarIcons";

afterEach(cleanup);

const EXPECTED_NAMES: readonly SolarIconName[] = [
  "newChat",
  "library",
  "tasks",
  "plugins",
  "skills",
  "sites",
  "experts",
  "assistant",
  "subscription",
  "quickAsk",
  "workbench",
  "swarm",
  "team",
  "advisor",
  "goal",
  "recent",
];

describe("SolarIcons (OCV5-1092 fine-line)", () => {
  it("exposes all P0 Solar icon names", () => {
    expect([...SOLAR_ICON_NAMES].sort()).toEqual([...EXPECTED_NAMES].sort());
    expect(SOLAR_ICON_NAMES).toHaveLength(EXPECTED_NAMES.length);
  });

  it.each(EXPECTED_NAMES)(
    "renders crisp fine-line stroke svg with semantic classes and aria-hidden for %s",
    (name) => {
      const { container } = render(<SolarIcon name={name} />);
      const svg = container.querySelector("svg");
      expect(svg).not.toBeNull();
      expect(svg).toHaveAttribute("data-solar-icon", name);
      expect(svg).toHaveAttribute("aria-hidden", "true");
      expect(svg).toHaveAttribute("width", "16");
      expect(svg).toHaveAttribute("height", "16");
      expect(svg).toHaveAttribute("viewBox", "0 0 24 24");
      expect(svg).toHaveAttribute("fill", "none");
      expect(svg).toHaveAttribute("stroke", "currentColor");
      expect(Number(svg!.getAttribute("stroke-width"))).toBeGreaterThan(0);
      expect(svg).toHaveClass("oc-solar-icon", `oc-solar-${name}`, "shrink-0");

      const primitives = Array.from(svg!.querySelectorAll("path, circle, rect, line, polyline, polygon"));
      expect(primitives.length).toBeGreaterThanOrEqual(2);
      for (const node of primitives) {
        expect(node.getAttribute("opacity")).not.toBe("0.5");
        expect(node.getAttribute("fill")).not.toBe("currentColor");
      }
      expect(container.innerHTML).not.toMatch(/#[0-9a-f]{3,6}/i);
    },
  );

  it("supports tone='inherit' without semantic color class while preserving fine-line stroke", () => {
    const { container } = render(<SolarIcon name="swarm" size={14} tone="inherit" className="custom-cls" />);
    const svg = container.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute("data-solar-icon", "swarm");
    expect(svg).toHaveAttribute("width", "14");
    expect(svg).toHaveAttribute("height", "14");
    expect(svg).toHaveAttribute("fill", "none");
    expect(svg).toHaveAttribute("stroke", "currentColor");
    expect(svg).toHaveClass("oc-solar-icon", "shrink-0", "custom-cls");
    expect(svg).not.toHaveClass("oc-solar-swarm");
  });

  it("renders faceted geometric gem paths for subscription icon (OCV5-1100)", () => {
    const { container } = render(<SolarIcon name="subscription" size={15} />);
    const svg = container.querySelector('svg[data-solar-icon="subscription"]');
    expect(svg).not.toBeNull();
    expect(svg?.querySelectorAll("path")).toHaveLength(3);
  });
});
