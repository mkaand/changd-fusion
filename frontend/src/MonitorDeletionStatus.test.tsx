import { render, screen, waitFor, fireEvent, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { MonitorDeletionStatus, useMonitorDeletions, type MonitorDeletionJob } from "./MonitorDeletionStatus";
import { api } from "./api";
vi.mock("./api", () => ({ api: vi.fn() }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const receipt: MonitorDeletionJob = {
  id: "request-1", monitor_id: "monitor-1", monitor_name: "Large history monitor",
  status: "running", started_at: new Date().toISOString(), finished_at: null,
  duration_ms: null, error_code: null,
};

it("starts nonblocking deletion, shows progress and reacts to server completion", async () => {
  let serverJobs: MonitorDeletionJob[] = [];
  vi.mocked(api).mockImplementation(async (path, method = "GET") => {
    if (path === "/monitor-deletions" && method === "GET") return { items: serverJobs };
    if (path === "/jobs/monitor-1/deletion" && method === "POST") {
      serverJobs = [receipt];
      return receipt;
    }
    throw Error("Unexpected request: " + method + " " + path);
  });
  const onSuccess = vi.fn();
  function Fixture() {
    const {jobs, beginDeletion, connectionError} = useMonitorDeletions(true, onSuccess);
    return <>
      <button onClick={() => void beginDeletion("monitor-1")}>Delete monitor</button>
      <MonitorDeletionStatus jobs={jobs} connectionError={connectionError}/>
    </>;
  }
  render(<Fixture/>);
  await userEvent.setup().click(screen.getByRole("button", {name:"Delete monitor"}));
  expect(await screen.findByRole("status")).toHaveTextContent("Deleting Large history monitor and history");
  expect(api).toHaveBeenCalledWith("/jobs/monitor-1/deletion", "POST", {});
  serverJobs = [{...receipt, status:"succeeded", finished_at:new Date().toISOString(), duration_ms:25}];
  fireEvent(window, new Event("online"));
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("were deleted"));
  expect(onSuccess).toHaveBeenCalledTimes(1);
});

it("restores in-progress deletion status after the component is remounted", async () => {
  vi.mocked(api).mockResolvedValue({items:[receipt]});
  function Fixture() {
    const {jobs, connectionError} = useMonitorDeletions(true, () => {});
    return <MonitorDeletionStatus jobs={jobs} connectionError={connectionError}/>;
  }
  const view = render(<Fixture/>);
  expect(await screen.findByRole("status")).toHaveTextContent("Deleting Large history monitor");
  view.unmount();
  render(<Fixture/>);
  expect(await screen.findByRole("status")).toHaveTextContent("Deleting Large history monitor");
});

it("reports worker failure rather than representing a failed deletion as completed", () => {
  render(<MonitorDeletionStatus jobs={[{...receipt,status:"failed",error_code:"SQLITE_BUSY",
    finished_at:new Date().toISOString()}]} connectionError={false}/>);
  expect(screen.getByRole("status")).toHaveTextContent("deletion failed (SQLITE_BUSY)");
});
