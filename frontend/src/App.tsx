import { useCallback, useEffect, useRef, useState, lazy, Suspense } from "react";
import {
  Layout,
  Input,
  Select,
  Menu,
  Button,
  Card,
  Typography,
  Table,
  Tag,
  Space,
  Modal,
  Form,
  Pagination,
  Alert,
  Empty,
  Spin,
  Drawer,
  Dropdown,
  App as AntApp,
} from "antd";
import {
  EyeOutlined,
  BellOutlined,
  SettingOutlined,
  LogoutOutlined,
  HistoryOutlined,
  BarChartOutlined,
  PlusOutlined,
  MenuOutlined,
  MoreOutlined,
} from "@ant-design/icons";
import { api, percent } from "./api";
import { monitorState, monitorStateColor, monitorStates, filterMonitors, isMonitorFailure } from "./monitor-status";
import { DEFAULT_MONITOR_PAGE_SIZE, MONITOR_PAGE_SIZE_OPTIONS } from "./monitor-pagination";
import { useThemeAdapter } from "./theme";
import { AllMyThemeControls } from "./AllMyThemeControls";
import { Login } from "./Login";
import { MonitorForm, defaults, isValidSelectedTextRule } from "./MonitorForm";
import { RegionPicker } from "./RegionPicker";
import { TextPicker } from "./TextPicker";
import { SelectedAreaPicker } from "./SelectedAreaPicker";
import { isValidCaptureArea } from "./capture-area";
import { MonitorUrlActions } from "./MonitorUrlActions";
import { ManualRunStatus } from "./ManualRunStatus";
import { MonitorDeletionStatus, useMonitorDeletions } from "./MonitorDeletionStatus";
import { VersionStamp } from "./VersionStamp";
const History = lazy(() =>
  import("./History").then((m) => ({ default: m.History })),
);
const Channels = lazy(() =>
  import("./Channels").then((m) => ({ default: m.Channels })),
);
const PrivateValues = lazy(() =>
  import("./PrivateValues").then((m) => ({ default: m.PrivateValues })),
);
const Deliveries = lazy(() =>
  import("./Deliveries").then((m) => ({ default: m.Deliveries })),
);
const AccountSecurity = lazy(() =>
  import("./AccountSecurity").then((m) => ({ default: m.AccountSecurity })),
);
const Settings = lazy(() =>
  import("./Settings").then((m) => ({ default: m.Settings })),
);
const Timeline = lazy(() =>
  import("./Timeline").then((m) => ({ default: m.Timeline })),
);
const Analytics = lazy(() =>
  import("./Analytics").then((m) => ({ default: m.Analytics })),
);
import logoLight from "./assets/logo-light.svg";
import logoDark from "./assets/logo-dark.svg";
const { Header, Sider, Content } = Layout;

function useCompactLayout() {
  const [compact, setCompact] = useState(() =>
    typeof window === "undefined" ? false : window.innerWidth < 1024,
  );
  useEffect(() => {
    const media = window.matchMedia("(max-width: 1023px)");
    const update = () => setCompact(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return compact;
}

type RefreshKind = "initial" | "silent" | "manual" | "mutation";
type PickerValues = Partial<Pick<Record<string, unknown>, "capture_mode" | "capture_selector" | "capture_selector_type" | "capture_area" | "extraction_mode" | "extraction_rule">>;
const pickerValueKeys = new Set(["capture_mode", "capture_selector", "capture_selector_type", "capture_area", "extraction_mode", "extraction_rule"]);

function retainUnchanged<T extends { id: string }>(previous: T[], next: T[]) {
  const known = new Map(previous.map((item) => [item.id, item]));
  return next.map((item) => {
    const current = known.get(item.id);
    return current && JSON.stringify(current) === JSON.stringify(item) ? current : item;
  });
}

export default function FusionApp() {
  const themeAdapter = useThemeAdapter();
  const compactLayout = useCompactLayout();
  const [pageSize, setPageSize] = useState(DEFAULT_MONITOR_PAGE_SIZE);
  const [monitorPage, setMonitorPage] = useState(1);
  const [query, setQuery] = useState(""),
    [stateFilter, setStateFilter] = useState<string>();
  const { message } = AntApp.useApp();
  const [user, setUser] = useState<any>(),
    [authLoading, setAuthLoading] = useState(true),
    [monitors, setMonitors] = useState<any[]>([]),
    [channels, setChannels] = useState<any[]>([]),
    [error, setError] = useState(""),
    [initialLoading, setInitialLoading] = useState(false),
    [manualRefreshing, setManualRefreshing] = useState(false),
    [page, setPage] = useState("jobs"),
    [selected, setSelected] = useState<any>(),
    [historyRefresh, setHistoryRefresh] = useState(0),
    [collapsed, setCollapsed] = useState(false),
    [navigationOpen, setNavigationOpen] = useState(false),
    [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [open, setOpen] = useState(false),
    [editing, setEditing] = useState<any>(),
    [saving, setSaving] = useState(false),
    [advancedOpen, setAdvancedOpen] = useState(false);
  const [form] = Form.useForm();
  const editorDraftRef = useRef<Record<string, unknown> | undefined>(undefined);
  const interactivePresenceRef = useRef<string | undefined>(undefined);
  const requestRef = useRef<AbortController | undefined>(undefined);
  const requestVersion = useRef(0);
  const loadedRef = useRef(false);
  useEffect(() => {
    const expire = () => {
      requestRef.current?.abort();
      setUser(null);
      setSelected(undefined);
      setMonitors([]);
      setChannels([]);
    };
    window.addEventListener("fusion-session-expired", expire);
    return () => window.removeEventListener("fusion-session-expired", expire);
  }, []);
  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    const heartbeat = async () => {
      if (disposed || !open || !user) return;
      try {
        const result = await api<{ id: string }>("/interactive-presence", "POST", interactivePresenceRef.current ? { id: interactivePresenceRef.current } : {});
        if (disposed) { void api(`/interactive-presence/${result.id}`, "DELETE").catch(() => undefined); return; }
        interactivePresenceRef.current = result.id;
      } catch {
        // Admission remains fail-closed on the server. Preview and Check Now
        // surface their own bounded error rather than inventing local success.
      }
    };
    if (open && user) {
      void heartbeat();
      timer = window.setInterval(() => void heartbeat(), 5_000);
    }
    return () => {
      disposed = true;
      if (timer) window.clearInterval(timer);
      const id = interactivePresenceRef.current;
      interactivePresenceRef.current = undefined;
      if (id) void api(`/interactive-presence/${id}`, "DELETE").catch(() => undefined);
    };
  }, [open, user]);
  const getUser = useCallback(async () => {
    try {
      setUser(await api("/users/me"));
    } catch {
      try {
        await api("/session/refresh", "POST", {});
        setUser(await api("/users/me"));
      } catch { setUser(null); }
    } finally {
      setAuthLoading(false);
    }
  }, []);
  const reload = useCallback(async (kind: RefreshKind = "mutation") => {
    if (requestRef.current) return false;
    const controller = new AbortController();
    const version = ++requestVersion.current;
    requestRef.current = controller;
    const includeChannels = kind === "initial" || kind === "mutation";
    if (kind === "initial") setInitialLoading(true);
    if (kind === "manual") setManualRefreshing(true);
    try {
      const [m, c] = await Promise.all([
        api<any[]>("/jobs", "GET", undefined, { signal: controller.signal }),
        includeChannels
          ? api<any[]>("/notifications", "GET", undefined, { signal: controller.signal })
          : Promise.resolve(undefined),
      ]);
      if (version !== requestVersion.current) return false;
      setMonitors((previous) => retainUnchanged(previous, m));
      if (c) setChannels((previous) => retainUnchanged(previous, c));
      setError("");
      loadedRef.current = true;
      return true;
    } catch (e) {
      if ((e as Error).name !== "AbortError" && kind !== "silent")
        setError((e as Error).message);
      return false;
    } finally {
      if (requestRef.current === controller) requestRef.current = undefined;
      if (kind === "initial") setInitialLoading(false);
      if (kind === "manual") setManualRefreshing(false);
    }
  }, []);
  const { jobs: deletionJobs, beginDeletion, hasActiveDeletion, connectionError: deletionStatusError } =
    useMonitorDeletions(Boolean(user && !user.public_access), () => void reload("mutation"));
  useEffect(() => {
    void getUser();
  }, [getUser]);
  useEffect(() => {
    if (user) void reload("initial");
  }, [user, reload]);
  useEffect(() => {
    if (!user) return;
    const silent = () => {
      if (document.visibilityState === "visible" && navigator.onLine && loadedRef.current)
        void reload("silent");
    };
    const visible = () => {
      if (document.visibilityState === "visible") silent();
    };
    const timer = window.setInterval(silent, 15000);
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("online", silent);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("online", silent);
      requestRef.current?.abort();
    };
  }, [user, reload]);
  const navigate = (key: string) => {
    setPage(key);
    setSelected(undefined);
    setNavigationOpen(false);
    history.replaceState(null, "", key === "jobs" ? "/jobs" : "/" + key);
  };
  const detail = async (id: string) => {
    try {
      setSelected(await api("/jobs/" + id));
      setPage("detail");
      history.replaceState(null, "", "/jobs/" + id);
    } catch (e) {
      void message.error((e as Error).message);
    }
  };
  const restoreEditorDraft = (draft: Record<string, unknown>) => {
    form.setFieldsValue(draft);
    if (Object.hasOwn(draft, "extraction_rule"))
      form.setFieldValue("extraction_rule", draft.extraction_rule);
    if (Object.hasOwn(draft, "capture_area"))
      form.setFieldValue("capture_area", draft.capture_area);
  };
  const returnToEditor = (appliedValues?: PickerValues) => {
    const restoredDraft = editorDraftRef.current ?? form.getFieldsValue(true);
    const intentionalValues = appliedValues && Object.keys(appliedValues).every((key) => pickerValueKeys.has(key))
      ? appliedValues
      : undefined;
    const nextDraft = intentionalValues
      ? { ...restoredDraft, ...intentionalValues }
      : restoredDraft;
    editorDraftRef.current = nextDraft;
    restoreEditorDraft(nextDraft);
    setPage("editor");
    if (["/jobs/editor/region-picker", "/jobs/editor/area-picker", "/jobs/editor/text-picker", "/jobs/editor/step-picker"].includes(location.pathname) && history.length > 1) history.back();
    else history.replaceState(null, "", "/jobs/editor");
  };
  useEffect(() => {
    const restore = () => {
      if (location.pathname === "/jobs/editor/region-picker" && open) setPage("region-picker");
      else if (location.pathname === "/jobs/editor/area-picker" && open) setPage("area-picker");
      else if (location.pathname === "/jobs/editor/text-picker" && open) setPage("text-picker");
      else if (location.pathname === "/jobs/editor/step-picker" && open) setPage("step-picker");
      else if (location.pathname === "/jobs/editor" && open) setPage("editor");
      else if (location.pathname.startsWith("/jobs/editor")) { setPage("jobs"); history.replaceState(null, "", "/jobs"); }
      else if (location.pathname === "/jobs") setPage("jobs");
    };
    window.addEventListener("popstate", restore);
    restore();
    return () => window.removeEventListener("popstate", restore);
  }, [open]);
  useEffect(() => {
    if (page === "editor" && open && editorDraftRef.current)
      restoreEditorDraft(editorDraftRef.current);
  }, [form, open, page]);
  useEffect(() => {
    if (user && /^\/jobs\/[a-f\d-]{36}$/.test(location.pathname))
      void detail(location.pathname.split("/")[2]);
  }, [user]);
  const edit = async (m?: any) => {
    setAdvancedOpen(false);
    setEditing(m);
    form.resetFields();
    const userDefaults = m ? {} : await api("/preferences/monitoring").catch(() => ({}));
    form.setFieldsValue(
      m ? { ...defaults, ...(await api("/jobs/" + m.id)) } : { ...defaults, ...userDefaults },
    );
    editorDraftRef.current = form.getFieldsValue(true);
    setOpen(true);
    if (compactLayout) {
      setPage("editor");
      history.pushState(null, "", "/jobs/editor");
    }
  };
  const save = async () => {
    setSaving(true);
    try {
      await form.validateFields();
      // Collapsed Advanced fields can be unmounted. Preserve their form-store
      // values, while keeping readonly server metadata out of the strict API.
      const allValues = form.getFieldsValue(true);
      const writableKeys = ["name", "url", "markdown_render", "selector", "muted_until", ...Object.keys(defaults)];
      const b = Object.fromEntries(writableKeys
        .filter((key) => Object.hasOwn(allValues, key))
        .map((key) => [key, allValues[key]]));
      if (!b.text_enabled && !b.visual_enabled)
        throw Error("Enable at least one detection method");
      if (b.capture_mode === "selected_area" && (!b.visual_enabled || !isValidCaptureArea(b.capture_area)))
        throw Error("Enable Visual detection, then select and apply a valid screenshot area before saving.");
      if (
        b.extraction_mode === "selected_text" &&
        !isValidSelectedTextRule(b.extraction_rule)
      )
        throw Error("Select text and apply a valid extraction rule before saving.");
      if (
        b.extraction_mode === "keyword_presence" &&
        (typeof b.keyword !== "string" || !b.keyword.trim())
      )
        throw Error("Enter a keyword or phrase to monitor.");
      await api(
        "/jobs" + (editing ? "/" + editing.id : ""),
        editing ? "PUT" : "POST",
        b,
      );
      setOpen(false);
      if (compactLayout) navigate("jobs");
      await reload("mutation");
      setHistoryRefresh((r) => r + 1);
      if (selected) await detail(selected.id);
    } catch (e) {
      if (e instanceof Error) void message.error(e.message);
    } finally {
      setSaving(false);
    }
  };
  const action = async (id: string, name: string) => {
    try {
      await api("/jobs/" + id + "/" + name, "POST", {});
      void message.success(
        name === "run"
          ? "Capture queued"
          : "Baseline reset; next successful capture establishes it",
      );
      await reload("mutation");
      if (selected?.id === id) setHistoryRefresh((r) => r + 1);
    } catch (e) {
      void message.error((e as Error).message);
    }
  };
  const remove = (m: any) => {
    if (hasActiveDeletion) {
      void message.warning("Another monitor deletion is running. Check its status before deleting another.");
      return;
    }
    return Modal.confirm({
      title: "Delete monitor and history?",
      content: "This action cannot be undone. Deletion will continue if you leave or reload this page.",
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          await beginDeletion(m.id);
          void message.info("Deletion started. Progress is shown on the page.");
        } catch (error) {
          void message.error((error as Error).message);
          throw error;
        }
      },
    });
  };
  if (authLoading)
    return (
      <div className="center">
        <Spin />
      </div>
    );
  if (!user) return <><Login onSuccess={() => void getUser()} /><VersionStamp /></>;
  const publicWorkspace = Boolean(user.public_access);
  const current = monitors.find((m) => m.id === selected?.id) ?? selected;
  const filteredMonitors = filterMonitors(monitors, query, stateFilter);
  const navigation = (
    <Menu
      selectedKeys={[page === "detail" ? "jobs" : page]}
      items={[
        { key: "jobs", icon: <EyeOutlined />, label: "Monitors" },
        { key: "notifications", icon: <BellOutlined />, label: "Notifications" },
        { key: "timeline", icon: <HistoryOutlined />, label: "Timeline" },
        { key: "analytics", icon: <BarChartOutlined />, label: "Analytics" },
        { key: "settings", icon: <SettingOutlined />, label: "Settings" },
      ]}
      onClick={({ key }) => navigate(key)}
    />
  );
  const signOut = async () => {
    try {
      await api("/logout", "POST", {});
      setUser(null);
    } catch (e) {
      void message.error((e as Error).message);
    }
  };
  return (
    <Layout className="shell">
      <Header className="header">
        {compactLayout && (
          <Button
            className="navigation-toggle"
            type="text"
            icon={<MenuOutlined />}
            aria-label="Open navigation"
            onClick={() => setNavigationOpen(true)}
          />
        )}
        <a
          href="/jobs"
          onClick={(e) => {
            e.preventDefault();
            navigate("jobs");
          }}
          className="brand"
        >
          <img src={themeAdapter.resolved === "dark" ? logoDark : logoLight} alt="Changd Fusion" />
          <span className="brand-name">Changd <span>Fusion</span></span>
        </a>
        <Space className="desktop-account-actions">
          <span className="user-name">{publicWorkspace ? "Public workspace" : user.firstname || "Account"}</span>
          <Suspense>
            <AccountSecurity signedOut={() => setUser(null)} sessionEstablished={() => void getUser()} />
          </Suspense>
          <Button icon={<LogoutOutlined />} onClick={() => void signOut()}>
            {publicWorkspace ? "Exit" : "Sign out"}
          </Button>
        </Space>
        {compactLayout && (
          <Dropdown
            open={accountMenuOpen}
            onOpenChange={setAccountMenuOpen}
            trigger={["click"]}
            placement="bottomRight"
            dropdownRender={() => (
              <div className="account-menu">
                <div className="account-menu-name">{publicWorkspace ? "Public workspace" : user.firstname || "Account"}</div>
                <Suspense>
                  <AccountSecurity signedOut={() => setUser(null)} sessionEstablished={() => void getUser()} onOpen={() => setAccountMenuOpen(false)} />
                </Suspense>
                <Button icon={<LogoutOutlined />} danger block onClick={() => void signOut()}>
                  {publicWorkspace ? "Exit" : "Sign out"}
                </Button>
              </div>
            )}
          >
            <Button type="text" aria-label="Open account menu" icon={<MoreOutlined />} />
          </Dropdown>
        )}
        <div className="theme-controls-slot">
          <AllMyThemeControls adapter={themeAdapter} />
        </div>
      </Header>
      <Layout>
        {compactLayout ? (
          <Drawer
            title="Changd Fusion"
            placement="left"
            open={navigationOpen}
            onClose={() => setNavigationOpen(false)}
            className="mobile-navigation"
          >
            {navigation}
          </Drawer>
        ) : (
          <Sider
            collapsible
            collapsed={collapsed}
            onCollapse={setCollapsed}
            collapsedWidth={64}
            theme={themeAdapter.resolved}
          >
            {navigation}
          </Sider>
        )}
        <Content className="content">
          {error && (
            <Alert
              title={error}
              type="error"
              showIcon
              action={<Button onClick={() => void reload("manual")}>Retry</Button>}
            />
          )}
          <Suspense
            fallback={
              <div role="status" aria-label="Loading page">
                <Spin />
              </div>
            }
          >
            {page === "editor" && compactLayout && open ? (
              <section className="mobile-monitor-editor" aria-label={editing ? "Edit monitor" : "New monitor"}>
                <div className="mobile-editor-header"><Button type="text" onClick={() => { setOpen(false); navigate("jobs"); }}>← Back</Button><Typography.Title level={3}>{editing ? "Edit monitor" : "New monitor"}</Typography.Title></div>
                <MonitorForm form={form} channels={channels} monitorId={editing?.id} advancedOpen={advancedOpen} setAdvancedOpen={setAdvancedOpen} useDefaults={false} onOpenMobileRegion={() => { editorDraftRef.current = form.getFieldsValue(true); setPage("region-picker"); history.pushState(null, "", "/jobs/editor/region-picker"); }} onOpenMobileArea={() => { editorDraftRef.current = form.getFieldsValue(true); setPage("area-picker"); history.pushState(null, "", "/jobs/editor/area-picker"); }} onOpenMobileText={() => { editorDraftRef.current = form.getFieldsValue(true); setPage("text-picker"); history.pushState(null, "", "/jobs/editor/text-picker"); }} onOpenMobileStep={() => { editorDraftRef.current = form.getFieldsValue(true); setPage("step-picker"); history.pushState(null, "", "/jobs/editor/step-picker"); }} />
                <div className="mobile-editor-actions"><Button onClick={() => { setOpen(false); navigate("jobs"); }}>Cancel</Button><Button type="primary" loading={saving} onClick={save}>Save monitor</Button></div>
              </section>
            ) : page === "region-picker" && compactLayout && open ? (
              <RegionPicker mobilePage monitorId={editing?.id} getDraft={() => form.getFieldsValue(true)} onSelect={(selector) => returnToEditor({ capture_selector_type: "css", capture_selector: selector })} onUseViewport={() => returnToEditor({ capture_mode: "viewport", capture_selector: "" })} onScrollStep={(step) => { const draft = editorDraftRef.current ?? form.getFieldsValue(true); const browser_steps = [...((draft.browser_steps as unknown[]) ?? []), step].slice(0, 20); editorDraftRef.current = { ...draft, browser_steps }; form.setFieldValue("browser_steps", browser_steps); }} onBackMobile={() => returnToEditor()} />
            ) : page === "area-picker" && compactLayout && open ? (
              <SelectedAreaPicker mobilePage monitorId={editing?.id} getDraft={() => form.getFieldsValue(true)} onScrollStep={(step) => { const draft = editorDraftRef.current ?? form.getFieldsValue(true); const browser_steps = [...((draft.browser_steps as unknown[]) ?? []), step].slice(0, 20); editorDraftRef.current = { ...draft, browser_steps }; form.setFieldValue("browser_steps", browser_steps); }} onApply={(capture_area) => { returnToEditor({ capture_mode: "selected_area", capture_area }); void message.success("Area applied to the editor. Save the monitor to persist it."); }} onBackMobile={() => returnToEditor()} />
            ) : page === "text-picker" && compactLayout && open ? (
              <TextPicker mobilePage monitorId={editing?.id} getDraft={() => form.getFieldsValue(true)} onApply={(rule) => { returnToEditor({ extraction_mode: "selected_text", extraction_rule: rule }); void message.success("Selection applied to the editor. Save the monitor to persist it."); }} onBackMobile={() => returnToEditor()} />
            ) : page === "step-picker" && compactLayout && open ? (
              <RegionPicker purpose="step" mobilePage monitorId={editing?.id} getDraft={() => form.getFieldsValue(true)} onSelect={() => {}} onUseViewport={() => {}} onAddStep={(step) => { const draft = editorDraftRef.current ?? form.getFieldsValue(true); const steps = [...((draft.browser_steps as unknown[]) ?? []), step].slice(0, 20); const next = { ...draft, browser_steps: steps }; editorDraftRef.current = next; form.setFieldValue("browser_steps", steps); }} onBackMobile={() => returnToEditor()} />
            ) : page === "timeline" ? (
              <Timeline monitors={monitors} />
            ) : page === "analytics" ? (
              <Analytics monitors={monitors} />
            ) : page === "settings" ? (
              <Settings channels={channels} monitors={monitors} reload={() => void reload("mutation")} report={(s: string) => void message.info(s)} admin={user.user_type === 2} signedOut={() => setUser(null)} theme={themeAdapter} />
            ) : page === "notifications" ? (
              <>
                <Channels
                  channels={channels}
                  monitors={monitors}
                  reload={() => void reload("mutation")}
                  report={(s) => void message.info(s)}
                />
                <Deliveries admin={user.user_type === 2} />
              </>
            ) : page === "detail" && current ? (
              <>
                <Button onClick={() => navigate("jobs")}>← Monitors</Button>
                <header className="monitor-detail-header">
                  <div className="monitor-detail-title-row"><Typography.Title level={2}>{current.name}</Typography.Title></div>
                  <div className="monitor-detail-actions" aria-label="Monitor actions">
                    <Button onClick={() => void edit(current)}>Edit</Button>
                    <Button type="primary" onClick={() => void action(current.id, "run")}>Check now</Button>
                    <Button onClick={() => void action(current.id, "reset")}>Reset baseline</Button>
                  </div>
                </header>
                <ManualRunStatus id={current.id} refresh={historyRefresh} />
                <Card>
                  <Space wrap className="monitor-detail-meta">
                    <Tag
                      color={monitorStateColor(current)}
                    >
                      {monitorState(current).replaceAll("_", " ")}
                    </Tag>
                    {current.text_enabled && <Tag>Text</Tag>}
                    {current.visual_enabled && (
                      <Tag>
                        {current.last_dimension_change
                          ? "Dimensions changed"
                          : "Visual: " + percent(current.last_percent)}
                      </Tag>
                    )}
                    {current.visual_enabled && (
                      <Tag>{current.capture_mode.replace("_", " ")}</Tag>
                    )}
                    {current.last_http_status && <Tag color={current.last_http_status >= 400 ? "red" : "green"}>HTTP {current.last_http_status}</Tag>}
                    <span>Configured interval: {current.interval_seconds}s</span>
                  </Space>
                  <div className="monitor-detail-url-row"><Typography.Paragraph className="monitor-url">{current.url}</Typography.Paragraph><MonitorUrlActions url={current.url} message={message} /></div>
                  {current.kind === "file" && current.file_metadata && <div className="file-metadata" aria-label="File metadata">
                    <div>ETag: {current.file_metadata.etag ?? "Unavailable"}</div>
                    <div>Last-Modified: {current.file_metadata.last_modified ?? "Unavailable"}</div>
                    <div>File Size: {current.file_metadata.size == null ? "Unavailable" : `${current.file_metadata.size.toLocaleString()} bytes`}</div>
                    <div>HTTP status: {current.file_metadata.status}</div>
                  </div>}
                  {isMonitorFailure(current) && current.last_error && (
                    <Alert className="monitor-detail-failure" title={current.last_error === "file_metadata_unavailable" ? "File metadata unavailable: no ETag, Last-Modified or reliable size" : current.last_error === "file_http_error" ? "File server returned an unsuccessful HTTP status" : current.last_error} type="error" description={`Failed captures preserve the baseline. Failure backoff may delay retries beyond the configured interval. Next attempt: ${current.enabled && !current.paused && current.next_run ? new Date(current.next_run).toLocaleString() : "Not scheduled"}.`} />
                  )}
                  <Typography.Paragraph className="monitor-baseline-help" type="secondary">
                    Each successful capture becomes the baseline for the next comparison.
                    Failed captures preserve the last valid baseline.
                  </Typography.Paragraph>
                </Card>
                <Card size="small" className="event">
                  <Space wrap>
                    <span>
                      Last attempted:{" "}
                      {current.last_run
                        ? new Date(current.last_run).toLocaleString()
                        : "Never"}
                    </span>
                    <span>
                      Last successful:{" "}
                      {current.last_success_at
                        ? new Date(current.last_success_at).toLocaleString()
                        : "No baseline yet"}
                    </span>
                    <span>
                      Next:{" "}
                      {current.enabled && !current.paused
                        ? new Date(current.next_run).toLocaleString()
                        : "Not scheduled"}
                    </span>
                    <span>Failures: {current.failure_count}</span>
                    <span>Duration: {current.execution_ms ?? "—"} ms</span>
                  </Space>
                  {current.warning_code && (
                    <Alert
                      type="warning"
                      title={"Warning: " + current.warning_code}
                    />
                  )}
                </Card>
                {current.kind === "browser" && (
                  <details>
                    <summary>Private browser values</summary>
                    <PrivateValues monitor={current} />
                  </details>
                )}
                <History id={current.id} refresh={historyRefresh} />
              </>
            ) : (
              <>
                <div className="dashboard-breadcrumb">Monitors <span>/</span> Active monitoring</div>
                <Space className="page-header dashboard-header" wrap>
                  <Typography.Title level={2}>Monitors</Typography.Title>
                  <span className="dashboard-caption">Unified text and visual checks</span>
                  <div className="dashboard-header-actions"><Button loading={manualRefreshing} onClick={() => void reload("manual")}>Refresh</Button><Button type="primary" icon={<PlusOutlined />} onClick={() => void edit()}>New monitor</Button></div>
                </Space>
                <div
                  className="dashboard-summary"
                  aria-label="Monitor overview"
                >
                  <Card size="small" className="summary-card">
                    <strong>{monitors.length}</strong> monitors
                  </Card>
                  <Card size="small" className="summary-card">
                    <strong>
                      {
                        monitors.filter((m) => m.enabled && !m.paused && !isMonitorFailure(m)).length
                      }
                    </strong>{" "}
                    active
                  </Card>
                  <Card size="small" className="summary-card summary-attention">
                    <strong>
                      {monitors.filter((m) => m.enabled && !m.paused && isMonitorFailure(m)).length}
                    </strong>{" "}
                    retrying
                  </Card>
                </div>
                <Space wrap className="dashboard-tools">
                  <Input.Search
                    type="search"
                    aria-label="Search monitors"
                    placeholder="Search name or URL"
                    value={query}
                    onChange={(e) => { setQuery(e.target.value); setMonitorPage(1); }}
                    allowClear
                  />
                  <Select
                    aria-label="Filter monitoring status"
                    placeholder="All statuses"
                    allowClear
                    value={stateFilter}
                    onChange={(next) => { setStateFilter(next); setMonitorPage(1); }}
                    className="status-filter"
                    options={monitorStates.map((value) => ({
                      value,
                      label: value.replaceAll("_", " "),
                    }))}
                  />
                </Space>
                {compactLayout ? (
                  <section className="monitor-card-list" aria-label="Monitor list">
                    {initialLoading ? (
                      <div className="mobile-loading" role="status" aria-label="Loading monitors"><Spin /></div>
                    ) : filteredMonitors.length === 0 ? (
                      <Card><Empty description="Create a monitor to track text and visual changes together." /></Card>
                    ) : (
                      filteredMonitors.slice((monitorPage - 1) * pageSize, monitorPage * pageSize).map((m) => (
                        <Card key={m.id} className="monitor-card" size="small">
                          <div className="monitor-card-heading">
                            <Button type="link" className="monitor-card-name" onClick={() => void detail(m.id)}>
                              {m.name}
                            </Button>
                            <Dropdown
                              trigger={["click"]}
                              menu={{
                                items: [
                                  { key: "edit", label: "Edit" },
                                  { key: "delete", danger: true, label: "Delete" },
                                ],
                                onClick: ({ key }) => key === "edit" ? void edit(m) : remove(m),
                              }}
                            >
                              <Button aria-label={`More actions for ${m.name}`} type="text" icon={<MoreOutlined />} />
                            </Dropdown>
                          </div>
                          <Space className="monitor-url-line" wrap><Typography.Paragraph className="monitor-url" type="secondary" ellipsis={{ rows: 2, tooltip: m.url }}>
                            {m.url}
                          </Typography.Paragraph><MonitorUrlActions url={m.url} message={message} compact /></Space>
                          <Space className="monitor-tags" wrap>
                            {m.text_enabled && <Tag>Text</Tag>}
                            {m.visual_enabled && <Tag color="blue">Visual</Tag>}
                            {m.kind !== "browser" && <Tag>{m.kind}</Tag>}
                            <Tag color={monitorStateColor(m)}>
                              {monitorState(m).replaceAll("_", " ")}
                            </Tag>
                            {m.warning_code && <Tag color="gold">Warning</Tag>}
                            {m.last_http_status && <Tag color={m.last_http_status >= 400 ? "red" : "green"}>HTTP {m.last_http_status}</Tag>}
                          </Space>
                          <dl className="monitor-card-meta">
                            <div><dt>Last checked</dt><dd>{m.last_run ? new Date(m.last_run).toLocaleString() : "Never"}</dd></div>
                            <div><dt>Last change</dt><dd>{m.last_change_at ? new Date(m.last_change_at).toLocaleString() : "—"}</dd></div>
                            {m.visual_enabled && <div><dt>Visual change</dt><dd>{m.last_dimension_change ? "Dimensions changed" : percent(m.last_percent)}</dd></div>}
                          </dl>
                          <div className="monitor-card-actions" aria-label="Monitor actions">
                            <Button onClick={() => void detail(m.id)}>Details</Button>
                            <Button type="primary" onClick={() => void action(m.id, "run")}>Check now</Button>
                            <Button onClick={() => void edit(m)}>Edit</Button>
                          </div>
                        </Card>
                      ))
                    )}
                    {filteredMonitors.length > 0 && <Pagination
                      className="mobile-monitor-pagination"
                      size="small" current={Math.min(monitorPage, Math.max(1, Math.ceil(filteredMonitors.length / pageSize)))}
                      pageSize={pageSize} total={filteredMonitors.length}
                      showSizeChanger pageSizeOptions={[...MONITOR_PAGE_SIZE_OPTIONS]}
                      onChange={(page, size) => { setMonitorPage(page); setPageSize(size); }}
                    />}
                  </section>
                ) : (
                <Card className="monitor-table-card">
                  <Table size="small" bordered
                    rowKey="id"
                    loading={initialLoading}
                    dataSource={filteredMonitors}
                    scroll={{ x: 1000 }}
                    pagination={{
                       current: Math.min(monitorPage, Math.max(1, Math.ceil(filteredMonitors.length / pageSize))),
                       pageSize, showSizeChanger: true, pageSizeOptions: [...MONITOR_PAGE_SIZE_OPTIONS],
                       hideOnSinglePage: false, showTotal: (total) => total + " monitors",
                       onChange: (page, size) => { setMonitorPage(page); setPageSize(size); },
                     }}
                    locale={{
                      emptyText: (
                        <Empty description="Create a monitor to track text and visual changes together." />
                      ),
                    }}
                    columns={[
                      {
                        title: "Monitor",
                        width: 118,
                        dataIndex: "name",
                        sorter: (a: any, b: any) =>
                          a.name.localeCompare(b.name),
                        render: (name: string, m: any) => (
                          <Button type="link" onClick={() => void detail(m.id)}>
                            {name}
                          </Button>
                        ),
                      },
                      {
                        title: "Detection",
                        width: 104,
                        render: (_, m: any) => (
                          <Space>
                            {m.text_enabled && <Tag>Text</Tag>}
                            {m.visual_enabled && <Tag color="blue">Visual</Tag>}
                            {m.kind !== "browser" && <Tag>{m.kind}</Tag>}
                          </Space>
                        ),
                      },
                      {
                        title: "URL",
                        width: 205,
                        responsive: ["md"],
                        render: (_, m: any) => <Space><Typography.Text ellipsis={{ tooltip: m.url }} style={{ maxWidth: 180 }}>{m.url}</Typography.Text><MonitorUrlActions url={m.url} message={message} compact /></Space>,
                      },
                      {
                        title: "Visual change",
                        width: 68,
                        dataIndex: "last_percent",
                        render: (v: string, m: any) =>
                          m.last_dimension_change ? (
                            <Tag>Dimensions changed</Tag>
                          ) : (
                            percent(v)
                          ),
                      },
                      {
                        title: "Status",
                        width: 96,
                        sorter: (a: any, b: any) =>
                          monitorState(a).localeCompare(monitorState(b)),
                        render: (_, m: any) => (
                          <Space wrap>
                            <Tag
                              color={monitorStateColor(m)}
                            >
                              {monitorState(m).replaceAll("_", " ")}
                            </Tag>
                            {m.warning_code && <Tag color="gold">Warning</Tag>}
                            {m.last_http_status && <Tag color={m.last_http_status >= 400 ? "red" : "green"}>HTTP {m.last_http_status}</Tag>}
                          </Space>
                        ),
                      },
                      {
                        title: "Last change",
                        width: 98,
                        dataIndex: "last_change_at",
                        responsive: ["lg"],
                        sorter: (a: any, b: any) =>
                          Date.parse(a.last_change_at ?? "1970-01-01") -
                          Date.parse(b.last_change_at ?? "1970-01-01"),
                        render: (s: string) =>
                          s ? new Date(s).toLocaleString() : "—",
                      },
                      {
                        title: "Last checked",
                        width: 98,
                        dataIndex: "last_run",
                        responsive: ["lg"],
                        render: (s: string) =>
                          s ? new Date(s).toLocaleString() : "Never",
                      },
                      {
                        responsive: ["lg"],
                        title: "Next check",
                        width: 92,
                        dataIndex: "next_run",
                        render: (s: string) => new Date(s).toLocaleString(),
                      },
                      {
                        title: "Actions",
                        width: 64,
                        align: "center" as const,
                        render: (_, m: any) => (
                          <Dropdown trigger={["click"]} menu={{ items: [{ key: "edit", label: "Edit" }, { key: "delete", danger: true, label: "Delete" }], onClick: ({ key }) => key === "edit" ? void edit(m) : remove(m) }}>
                            <Button type="text" aria-label={`Actions for ${m.name}`} icon={<MoreOutlined />} />
                          </Dropdown>
                        ),
                      },
                    ]}
                  />
                </Card>
                )}
              </>
            )}
          </Suspense>
        </Content>
      </Layout>
      {!compactLayout && <Modal
        className="monitor-editor-modal"
        open={open}
        title={editing ? "Edit monitor" : "New monitor"}
        onCancel={() => setOpen(false)}
        footer={<div className="monitor-editor-footer"><Button onClick={() => setOpen(false)}>Cancel</Button><Button type="primary" loading={saving} onClick={save}>Save monitor</Button></div>}
        width={900}
        destroyOnHidden
      >
        <MonitorForm form={form} channels={channels} monitorId={editing?.id} useDefaults={false} />
      </Modal>}
      <MonitorDeletionStatus jobs={deletionJobs} connectionError={deletionStatusError} />
      <VersionStamp />
    </Layout>
  );
}
