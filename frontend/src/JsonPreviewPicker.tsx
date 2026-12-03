import { useMemo, useState, type ReactNode } from "react";
import { Alert, Button, Modal, Tree, Typography } from "antd";
import { api } from "./api";

export type JsonTreeNode = { key: string; title: ReactNode; children?: JsonTreeNode[] };
const MAX_NODES = 320;
const MAX_DEPTH = 12;
function keyPath(parent: string, key: string) {
  return /^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(key) ? parent + "." + key :
    parent + "[" + JSON.stringify(key) + "]";
}
function sampleText(value: unknown): string {
  let serialized = JSON.stringify(value);
  if (serialized === undefined) serialized = "undefined";
  return serialized.length > 90 ? serialized.slice(0, 87) + "..." : serialized;
}

// Each array level has one wildcard child, aggregating keys across sample
// elements rather than hard-coding [0] and losing dynamic DNS answers.
export function jsonPreviewTree(value: unknown): JsonTreeNode[] {
  let count = 0;
  function make(name: string, path: string, values: unknown[], depth: number): JsonTreeNode | null {
    if (++count > MAX_NODES || path.length > 240) return null;
    const objects = values.filter(v => v !== null && typeof v === "object" && !Array.isArray(v)) as Record<string, unknown>[];
    const arrays = values.filter(Array.isArray) as unknown[][];
    let children: JsonTreeNode[] | undefined;
    if (depth < MAX_DEPTH && arrays.length) {
      const samples = arrays.flatMap(arr => arr.slice(0, 20)).slice(0, 80);
      children = samples.length ? [make("[*]", path + "[*]", samples, depth + 1)].filter((v): v is JsonTreeNode => Boolean(v)) : undefined;
    } else if (depth < MAX_DEPTH && objects.length) {
      const all = [...new Set(objects.flatMap(o => Object.keys(o)))].sort();
      children = all.map(key => {
        const next = objects.filter(o => Object.hasOwn(o, key)).map(o => o[key]);
        return make(key, keyPath(path, key), next, depth + 1);
      }).filter((node): node is JsonTreeNode => Boolean(node));
    }
    const example = arrays.length ? "Array (" + arrays[0].length + ")" : objects.length ? "Object" : sampleText(values[0]);
    return { key: path, title: <span className="json-preview-node"><code>{name}</code><Typography.Text type="secondary">{example}</Typography.Text></span>, children };
  }
  const tree = make("$", "$", [value], 0);
  return tree ? [tree] : [];
}

export function JsonPreviewPicker({
  getUrl, selectedPaths, onApply,
}: {
  getUrl: () => string;
  selectedPaths: string[];
  onApply: (paths: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [value, setValue] = useState<unknown>(undefined);
  const [checked, setChecked] = useState<string[]>([]);
  const treeData = useMemo(() => jsonPreviewTree(value), [value]);
  const preview = async () => {
    const url = getUrl()?.trim();
    if (!url) { setError("Enter an API URL before previewing JSON."); return; }
    setLoading(true); setError("");
    try {
      const response = await api<{ json: unknown }>("/json-preview", "POST", { url }, { timeoutMs: 15000 });
      setValue(response.json);
      setChecked(selectedPaths);
      setOpen(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to preview JSON.");
    } finally { setLoading(false); }
  };
  return <section aria-label="JSON field picker" className="json-field-picker">
    <Button onClick={() => void preview()} loading={loading}>Preview JSON &amp; select fields</Button>
    <Typography.Text type="secondary">
      {selectedPaths.length ? "Monitoring selected keys: " + selectedPaths.join(", ") :
        "No fields selected: monitoring the entire JSON response (legacy behavior)."}
    </Typography.Text>
    {error && <Alert type="warning" showIcon title={error}/>}
    <Modal
      open={open} title="JSON Preview & Key Selection" width={720}
      onCancel={() => setOpen(false)}
      okText="Apply selected fields"
      okButtonProps={{ disabled: !checked.length || checked.length > 20 }}
      onOk={() => { onApply([...new Set(checked)].slice(0, 20)); setOpen(false); }}
      destroyOnHidden
    >
      <Typography.Paragraph type="secondary">Expand objects and arrays, then check the keys to monitor. Arrays use [*] to select values from every entry. Only checked keys trigger changes.</Typography.Paragraph>
      <div className="json-preview-tree">
        <Tree
          checkable checkStrictly defaultExpandAll
          treeData={treeData}
          checkedKeys={checked}
          onCheck={(keys) => setChecked((Array.isArray(keys) ? keys : keys.checked).map(String))}
        />
      </div>
      <Typography.Text type="secondary">Selected fields: {checked.length} / 20</Typography.Text>
      <Button type="link" onClick={() => { onApply([]); setOpen(false); }}>Use entire JSON (clear selection)</Button>
    </Modal>
  </section>;
}
