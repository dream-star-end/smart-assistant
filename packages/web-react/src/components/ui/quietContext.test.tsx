import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { Button } from "./Button";
import { QuietSurface } from "./Quiet";
import { useQuiet } from "./quietContext";

afterEach(cleanup);

function QuietProbe() {
  const quiet = useQuiet();
  return <span data-testid="quiet-probe">{quiet ? "quiet" : "default"}</span>;
}

test("QuietSurface re-exported by Quiet.tsx shares context with Button via quietContext", () => {
  const { rerender } = render(
    <>
      <QuietProbe />
      <Button variant="accent">操作</Button>
    </>,
  );
  expect(screen.getByTestId("quiet-probe")).toHaveTextContent("default");
  expect(screen.getByRole("button", { name: "操作" })).toHaveClass("bg-accent");

  rerender(
    <QuietSurface>
      <QuietProbe />
      <Button variant="accent">操作</Button>
    </QuietSurface>,
  );
  expect(screen.getByTestId("quiet-probe")).toHaveTextContent("quiet");
  expect(screen.getByRole("button", { name: "操作" })).toHaveClass("bg-primary");
});
