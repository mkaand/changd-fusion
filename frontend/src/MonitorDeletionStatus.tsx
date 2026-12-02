import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Spin } from "antd";
import { api } from "./api";

export type MonitorDeletionJob = {
  id: string;
  monitor_id: string;
  monitor_name: string;
  status: "running" | "succeeded" | "failed" | "interrupted";
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  error_code: string | null;
};

export function useMonitorDeletions(enabled: boolean, onCompleted: () => void) {
  const [jobs, setJobs] = useState<MonitorDeletionJob[]>([]);
  const [connectionError, setConnectionError] = useState(false);
  const jobsRef = useRef<MonitorDeletionJob[]>([]);
  const onCompletedRef = useRef(onCompleted);
  const requestSeq = useRef(0);
  onCompletedRef.current = onCompleted;

  const refresh = useCallback(async () => {
    const version = ++requestSeq.current;
    try {
      const response = await api<{ items: MonitorDeletionJob[] }>("/monitor-deletions");
      if (version !== requestSeq.current) return;
      const previous = jobsRef.current;
      const next = response.items ?? [];
      jobsRef.current = next;
      setJobs(next);
      setConnectionError(false);
      // Refresh list only on a newly completed deletion, never on every poll.
      if (next.some((item) =>
        item.status === "succeeded" &&
        previous.some((old) => old.id === item.id && old.status === "running")
      )) onCompletedRef.current();
    } catch {
      if (version === requestSeq.current && jobsRef.current.some((item) => item.status === "running"))
        setConnectionError(true);
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      jobsRef.current = [];
      setJobs([]);
      return;
    }
    void refresh();
    const onVisible = () => {
      if (document.visibilityState === "visible" && navigator.onLine) void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onVisible);
    return () => {
      requestSeq.current++;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onVisible);
    };
  }, [enabled, refresh]);

  const hasActiveDeletion = jobs.some((job) => job.status === "running");
  useEffect(() => {
    if (!enabled || !hasActiveDeletion) return;
    const interval = window.setInterval(() => void refresh(), 2500);
    return () => window.clearInterval(interval);
  }, [enabled, hasActiveDeletion, refresh]);

  const beginDeletion = useCallback(async (monitorId: string) => {
    const job = await api<MonitorDeletionJob>("/jobs/" + monitorId + "/deletion", "POST", {});
    jobsRef.current = [job, ...jobsRef.current.filter((item) => item.id !== job.id)];
    setJobs(jobsRef.current);
    setConnectionError(false);
    void refresh();
    return job;
  }, [refresh]);

  return { jobs, beginDeletion, hasActiveDeletion, connectionError };
}

export function MonitorDeletionStatus({jobs, connectionError}: {
  jobs: MonitorDeletionJob[];
  connectionError: boolean;
}) {
  const recent = jobs.find((job) =>
    job.status === "running" ||
    (job.finished_at !== null && Date.now() - Date.parse(job.finished_at) < 600_000)
  );
  if (!recent) return null;
  const name = recent.monitor_name || "Monitor";
  const content = recent.status === "running"
    ? "Deleting " + name + " and history… This continues if you leave this page."
    : recent.status === "succeeded"
      ? name + " and its history were deleted."
      : recent.status === "interrupted"
        ? name + ": deletion was interrupted. Verify the monitor still exists before retrying."
        : name + ": deletion failed (" + (recent.error_code ?? "operation_failed") + "). You can retry explicitly.";
  return <div className="monitor-deletion-status" role="status" aria-live="polite">
    <Alert
      showIcon
      type={recent.status === "succeeded" ? "success" : recent.status === "running" ? "info" : "warning"}
      icon={recent.status === "running" ? <Spin size="small" /> : undefined}
      title={content}
      description={connectionError && recent.status === "running" ? "Cannot check progress right now. The server operation may still be running; status will be retried." : undefined}
    />
  </div>;
}
