import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { App as AntApp } from "antd";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import FusionApp from "./App";
import { api } from "./api";
import { DEFAULT_MONITOR_PAGE_SIZE, MONITOR_PAGE_SIZE_OPTIONS } from "./monitor-pagination";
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
  expect(DEFAULT_MONITOR_PAGE_SIZE).toBe(25);
  expect(MONITOR_PAGE_SIZE_OPTIONS).toEqual(["25","50","100"]);
  const thirdPage=document.querySelector(".ant-pagination-item-3");
  expect(thirdPage).not.toBeNull();
  await userEvent.setup().click(thirdPage!);
  await waitFor(()=>expect(document.querySelectorAll(".ant-table-tbody .ant-table-row").length).toBe(18));
});
