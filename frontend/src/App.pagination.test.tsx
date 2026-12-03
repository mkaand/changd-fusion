import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { App as AntApp } from "antd";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import FusionApp from "./App";
import { api } from "./api";
vi.mock("./api", async () => ({...(await vi.importActual<typeof import("./api")>("./api")), api:vi.fn()}));
const monitors = Array.from({length:68},(_,i)=>({
  id:"00000000-0000-4000-8000-"+String(i+1).padStart(12,"0"),
  name:"Monitor "+String(i+1).padStart(2,"0"),url:"https://example.com/"+i,
  kind:"api",enabled:true,paused:false,monitor_state:"healthy",interval_seconds:300,
  next_run:new Date().toISOString(),channel_ids:[],
}));
beforeEach(()=>{
  Object.defineProperty(window,"innerWidth",{configurable:true,value:1280});
  vi.mocked(api).mockImplementation(async (path)=>{
    if(path==="/users/me")return {id:"owner",email:"owner@example.com"} as never;
    if(path==="/jobs")return monitors as never;
    if(path==="/notifications")return [] as never;
    if(path==="/monitor-deletions")return {items:[]} as never;
    throw Error("Unexpected API: "+path);
  });
});
afterEach(()=>{cleanup();vi.clearAllMocks();window.history.replaceState(null,"","/");});
it("pages desktop monitor table 25 by default and offers 50 or 100 rows",async()=>{
  render(<AntApp><FusionApp/></AntApp>);
  await waitFor(()=>expect(document.querySelectorAll(".ant-table-tbody .ant-table-row").length).toBe(25));
  const select=document.querySelector(".ant-pagination-options .ant-select-selector");
  expect(select).not.toBeNull();
  await userEvent.setup().click(select! as Element);
  await userEvent.setup().click(screen.getByText("50 / page",{exact:true}));
  await waitFor(()=>expect(document.querySelectorAll(".ant-table-tbody .ant-table-row").length).toBe(50));
});
