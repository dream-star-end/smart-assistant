import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { TurnCostReminder } from "./TurnCostReminder";

describe("TurnCostReminder", () => {
  test("高额消费强告警已退场，不再渲染任何横幅或 alert", () => {
    const { container } = render(<TurnCostReminder credits="731" />);

    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
