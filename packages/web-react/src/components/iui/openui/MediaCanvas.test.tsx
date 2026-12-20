import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MediaCanvas } from "./MediaCanvas";

describe("MediaCanvas", () => {
  it("fails closed for network destinations", () => {
    render(<MediaCanvas items={[{ kind: "image", src: "https://example.invalid/a.png", alt: "外链" }]} />);
    expect(screen.getByText("媒体暂不可用")).toBeTruthy();
    expect(document.querySelector("img")).toBeNull();
  });

  it("does not render arbitrary markup from captions", () => {
    render(<MediaCanvas title="媒体" items={[{ kind: "audio", src: "/assets/demo.mp3", caption: "<script>alert(1)</script>" }]} />);
    expect(screen.getByText("<script>alert(1)</script>")).toBeTruthy();
    expect(document.querySelector("script")).toBeNull();
  });
});
