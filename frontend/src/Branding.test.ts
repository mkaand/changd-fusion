import { expect, it } from "vitest";
import lightLogo from "./assets/logo-light.svg?raw";
import darkLogo from "./assets/logo-dark.svg?raw";
import icon from "./assets/logo.svg?raw";

it("keeps Concept A radar/CF geometry consistent in light and dark themes", () => {
  for (const source of [lightLogo, darkLogo, icon]) {
    const svg = new DOMParser().parseFromString(source, "image/svg+xml");
    expect(svg.querySelector("parsererror")).toBeNull();
    expect(svg.documentElement.getAttribute("viewBox")).toBe("0 0 96 96");
    expect(svg.querySelectorAll("path").length).toBeGreaterThanOrEqual(5);
    expect(source).toContain("#08F1AF");
    expect(source).toContain("#1866FF");
  }
  expect(lightLogo).toContain("#0B1B3C");
  expect(darkLogo).toContain("#F9FCFF");
  expect(icon).toContain('rx="22"');
});
