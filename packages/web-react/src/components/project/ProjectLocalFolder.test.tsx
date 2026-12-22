import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import type { DesktopDeviceSummary } from "../../lib/api/desktopApi";
import {
  ProjectLocalFolderChip,
  ProjectLocalFolderNotice,
  projectLocalFolderNavigation,
  projectLocalFolders,
} from "./ProjectLocalFolder";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function device(id: string, online: boolean, roots: Array<[string, string]>, name = `\u7535\u8111${id}`): DesktopDeviceSummary {
  return {
    id,
    public_name: name,
    platform: "darwin",
    online,
    routing_mode: "desktop",
    cert_expires_at: null,
    last_enrolled_at: null,
    last_seen_at: null,
    project_roots: roots.map(([project_id, folder_name]) => ({ project_id, folder_name, path: `/Users/me/${folder_name}` })),
  };
}

describe("projectLocalFolders", () => {
  it("lists only devices that bound this project, this computer first, then online ones", () => {
    const devices = [
      device("a", false, [["p1", "old-app"]]),
      device("b", true, [["p1", "app"]]),
      device("c", true, [["p2", "other"]]),
      device("d", false, [["p1", "here-app"]]),
    ];
    const got = projectLocalFolders(devices, "p1", "d");
    expect(got.map((f) => f.deviceId)).toEqual(["d", "b", "a"]);
    expect(got[0]).toMatchObject({ isThisDevice: true, folderName: "here-app", online: false });
    expect(projectLocalFolders(devices, "p3", null)).toEqual([]);
  });
});

describe("ProjectLocalFolderChip / Notice", () => {
  it("chip shows folder and device; offline is greyed", () => {
    render(<ProjectLocalFolderChip folders={projectLocalFolders([device("a", false, [["p1", "app"]], "MacBook")], "p1", null)} />);
    const chip = screen.getByTestId("project-local-folder-chip");
    expect(chip).toHaveTextContent("\u672c\u673a\u6587\u4ef6\u5939\uff1aapp\uff08MacBook \u00b7 \u79bb\u7ebf\uff09");
    expect(chip.className).toContain("text-faint");
  });

  it("web: says which computer holds the files and offers opening the desktop app, not \u201cno folder\u201d", () => {
    const assign = vi.spyOn(projectLocalFolderNavigation, "openDesktopUrl").mockImplementation(() => {});
    render(
      <ProjectLocalFolderNotice
        projectId="p1"
        isDesktop={false}
        folders={projectLocalFolders([device("a", true, [["p1", "app"]], "MacBook")], "p1", null)}
      />,
    );
    expect(screen.getByText(/\u6b64\u9879\u76ee\u7684\u6587\u4ef6\u5728 MacBook \u4e0a/)).toBeInTheDocument();
    expect(screen.queryByText(/\u6ca1\u6709\u81ea\u5df1\u7684\u6587\u4ef6\u5939/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "\u5728\u684c\u9762\u7248\u6253\u5f00" }));
    expect(assign).toHaveBeenCalledWith("openclaude://open?path=%2Fp%2Fp1%2Ffiles");
  });

  it("this computer: reveals the folder in Finder / Explorer", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 ClarvyDesktop/1.2.3 (darwin; arm64)");
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    render(
      <ProjectLocalFolderNotice
        projectId="p1"
        isDesktop
        folders={projectLocalFolders([device("a", true, [["p1", "app"]])], "p1", "a")}
      />,
    );
    expect(screen.getByRole("heading", { name: "电脑本地文件夹" })).toBeInTheDocument();
    expect(screen.getByText(/\u6b64\u9879\u76ee\u7684\u6587\u4ef6\u5728 \u8fd9\u53f0\u7535\u8111 \u4e0a/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "\u5728\u6587\u4ef6\u5939\u4e2d\u663e\u793a" }));
    expect(open).toHaveBeenCalledWith("/__desktop/open-project?projectId=p1&action=reveal", "_blank");
  });

  it("desktop chip: clicking reveals folder in Finder / Explorer", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 ClarvyDesktop/1.2.3 (darwin; arm64)");
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    render(
      <ProjectLocalFolderChip
        projectId="p1"
        isDesktop
        folders={projectLocalFolders([device("a", true, [["p1", "app"]])], "p1", "a")}
      />,
    );
    fireEvent.click(screen.getByTestId("project-local-folder-chip"));
    expect(open).toHaveBeenCalledWith("/__desktop/open-project?projectId=p1&action=reveal", "_blank");
  });
});
