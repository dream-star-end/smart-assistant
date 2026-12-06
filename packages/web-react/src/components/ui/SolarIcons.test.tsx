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
  "subscription",
  "quickAsk",
  "workbench",
  "swarm",
  "team",
  "advisor",
  "goal",
  "recent",
];

describe("SolarIcons (OCV5-1086)", () => {
  it("exposes all 15 P0 Solar icon names", () => {
    expect([...SOLAR_ICON_NAMES].sort()).toEqual([...EXPECTED_NAMES].sort());
    expect(SOLAR_ICON_NAMES).toHaveLength(15);
  });

  it.each(EXPECTED_NAMES)(
    "renders valid duotone svg with semantic classes and aria-hidden for %s",
    (name) => {
      const { container } = render(<SolarIcon name={name} />);
      const svg = container.querySelector("svg");
      expect(svg).not.toBeNull();
      expect(svg).toHaveAttribute("data-solar-icon", name);
      expect(svg).toHaveAttribute("aria-hidden", "true");
      expect(svg).toHaveAttribute("width", "16");
      expect(svg).toHaveAttribute("height", "16");
      expect(svg).toHaveClass("oc-solar-icon", `oc-solar-${name}`, "shrink-0");

      const paths = Array.from(svg!.querySelectorAll("path"));
      expect(paths.length).toBeGreaterThanOrEqual(2);
      const hasDuotoneLayer = paths.some((p) => p.getAttribute("opacity") === "0.5");
      const hasSolidLayer = paths.some((p) => p.getAttribute("opacity") === null);
      expect(hasDuotoneLayer).toBe(true);
      expect(hasSolidLayer).toBe(true);

      for (const path of paths) {
        expect(path).toHaveAttribute("fill", "currentColor");
        expect(path.getAttribute("d")?.trim().length).toBeGreaterThan(0);
      }
      expect(container.innerHTML).not.toMatch(/#[0-9a-f]{3,6}/i);
    },
  );

  it("supports tone='inherit' without semantic color class while preserving duotone layers", () => {
    const { container } = render(<SolarIcon name="swarm" size={14} tone="inherit" className="custom-cls" />);
    const svg = container.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute("data-solar-icon", "swarm");
    expect(svg).toHaveAttribute("width", "14");
    expect(svg).toHaveAttribute("height", "14");
    expect(svg).toHaveClass("oc-solar-icon", "shrink-0", "custom-cls");
    expect(svg).not.toHaveClass("oc-solar-swarm");
  });
});
