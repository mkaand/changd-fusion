import { render, screen, cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { VersionStamp } from "./VersionStamp";
vi.mock("./build-metadata", () => ({ buildMetadata: { version: "0.4.14" } }));
afterEach(cleanup);
it("shows a subtle application version sourced from build metadata", () => {
  render(<VersionStamp />);
  expect(screen.getByLabelText("Changd Fusion version 0.4.14")).toHaveTextContent("v0.4.14");
  expect(screen.getByLabelText("Changd Fusion version 0.4.14")).toHaveClass("fusion-version-stamp");
});
