import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { JsonPreviewPicker, jsonPreviewTree, type JsonTreeNode } from "./JsonPreviewPicker";
import { api } from "./api";

vi.mock("./api", () => ({ api: vi.fn() }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const response={Status:0, Question:[{name:"hls.ibb.gov.tr.",type:1}],
  Answer:[{data:"212.174.15.22",TTL:27},{data:"185.68.222.42",TTL:9}]};
const flatten=(nodes:JsonTreeNode[]):string[]=>nodes.flatMap(n=>[n.key,...flatten(n.children??[])]);

it("shows wildcard paths for nested JSON arrays rather than only the first answer",()=>{
  const keys=flatten(jsonPreviewTree(response));
  expect(keys).toContain("$.Answer[*].data");
  expect(keys).toContain("$.Answer[*].TTL");
  expect(keys).toContain("$.Question[*].name");
  expect(keys).toContain("$.Status");
  expect(flatten(jsonPreviewTree({"strange.key": {value:true}}))).toContain('$["strange.key"].value');
});

it("loads JSON using the authenticated app API and applies selected paths",async()=>{
  vi.mocked(api).mockResolvedValue({json:response});
  const applied=vi.fn();
  render(<JsonPreviewPicker getUrl={()=>"https://dns.google/resolve?name=hls.ibb.gov.tr&type=A"} selectedPaths={[]} onApply={applied}/>);
  await userEvent.setup().click(screen.getByRole("button",{name:"Preview JSON & select fields"}));
  expect(await screen.findByText("JSON Preview & Key Selection")).toBeInTheDocument();
  expect(api).toHaveBeenCalledWith("/json-preview","POST",{url:"https://dns.google/resolve?name=hls.ibb.gov.tr&type=A"},{timeoutMs:15000});
  const leaf=screen.getByText("data",{exact:true});
  const node=leaf.closest(".ant-tree-treenode");
  expect(node).not.toBeNull();
  const check=node!.querySelector(".ant-tree-checkbox");
  expect(check).not.toBeNull();
  fireEvent.click(check!);
  await userEvent.setup().click(screen.getByRole("button",{name:"Apply selected fields"}));
  expect(applied).toHaveBeenCalledWith(["$.Answer[*].data"]);
});

it("does not silently save a selection when remote preview fails",async()=>{
  vi.mocked(api).mockRejectedValue(Error("The target did not return valid JSON"));
  const applied=vi.fn();
  render(<JsonPreviewPicker getUrl={()=>"https://example.org/api"} selectedPaths={[]} onApply={applied}/>);
  await userEvent.setup().click(screen.getByRole("button",{name:"Preview JSON & select fields"}));
  await waitFor(()=>expect(screen.getByText("The target did not return valid JSON")).toBeInTheDocument());
  expect(applied).not.toHaveBeenCalled();
});
